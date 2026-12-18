# Who decides: the dialog and the agent's decisions

A gate, a pause, a change of a run's pipeline and a state changed outside kodel wait for a person.
By default the person decides with a command (`kodel gate`, `resume`, `pipeline changes apply`, `ack`),
after the agent has told them what is asked. The project config can change how, in one strict block.
Every switch is off by default, and a misspelled key is an error that names it.

```yaml
decisions:
  dialog: false            # the form in the coding agent's own interface
  agent:
    gate: false            # the agent may approve or reject a gate when the person tells it to
    pipeline_change: false # the agent may accept a change of a run's pipeline when told to
    answer_question: false # the agent may answer a step's question when told to (never accept a check)
    cancel_run: false      # a manager may cancel a run when told to (never a worker or a server with no role)
    start_task: false      # a manager may start a task's run and agent when told to
    stop_agent: false      # a manager may stop the agent of a run when told to
    exec: false            # a manager may run any command line in a working copy (read only as committed)
```

The server reads the block when it starts, so a change applies the next time the agent connects. If the
config cannot be read (a typo in a key, for example), the server starts with everything off and the
dialog off, without an error; a command that reads the config names the problem. Projects and their settings are changed only by the person, never by an agent's tool (`docs/daemon.md`, "Projects from
the window"); `decisions.agent` does not reach them. Only the person edits this block:
a project should tell its agent not to (this repository does, in `AGENTS.md`), since a switch the agent
can turn on for itself protects nothing. In a project of the node the person changes it in Settings › Agent rights,
or by accepting a proposal of a manager in its card (`docs/settings.md`): the manager may propose a switch, never turn
it on, and the card says what each one lets an agent do. The config of a project of the node lives under the state
base, which the agents' sandbox does not open, so a change there takes effect from the agent's next call.

## The attempt, who decided, and how to decide

A decision of a gate is of the attempt the person was shown: a gate that has moved on to another attempt refuses it
(`ATTEMPT_MISMATCH`) and the person looks again; `kodel gate --attempt <n>` pins it from a terminal, and the command an
agent gives the person names it. A step that is not a gate is never decided as one (`NOT_AT_GATE`). The journal keeps
who decided: the way (`decided_via`: `cli`, `tui`, `web`, `dialog`, `local` or `server`) and, from a paired device,
the device's id (`decider`); the history shows it beside the decision (`docs/run-formats.md`).

Where a pipeline names owners of its stages and steps (`docs/pipelines.md`, "Stages and owners"), a decision is also
refused to a person who holds none of the owning roles (`ROLE_REQUIRED`). On a node the person holds every role, so
this never refuses there; an agent that decides for a person (`decisions.agent`) is checked with that person's roles.

What the agent tells the person comes from the host: `how_to_decide` (and `how_to_resume`) of an answer is
`{cli?, url?, text}`. The node gives the command of `kodel` (`cli`, and `text` that names it); a host that decides
elsewhere gives its own (a page in `url`, the words in `text`, `NextStepOptions.howToDecide`), and then no text of the
answer names a command of `kodel`, `kodel wait` or a way to run one in the background unless the host offers it.

## Comments at a gate

Every gate takes comments while it waits: rows of its `results` columns, recorded by the person from the
web page or the TUI, or by the agent in the person's name with `pipeline_report_result`. The web page and
the TUI record a comment as `location` (`path:8-10`, `path`, `attachment:plan.md@1:7-9`) and
`description`; a gate that declares no `results` takes exactly those two columns, and a gate that declares
its own takes theirs only if it has those two:

```yaml
results:
  columns:
    location:    location
    description: text
```

A comment has no rank: the agent addresses every one. On the web page a person comments on text they
select in a file's window; the comment keeps the lines of the source the selection covers, and the
selected text leads its description as a quote, `"<quote>" — <comment>`, so the agent reads the words
the person meant in the same row. A rejection always sends the comments back: the step it returns to
reads them after the person's reason, under `The person's comments on this gate. Address every one:`.

An approval of a gate that has comments is an explicit choice, and no client makes it for the person:

- **carry** (`kodel gate approve <run> --with-comments`, "Send to the agent" on the web page, `s` in the
  TUI): every step the approval leads into gets them in its prompt, as a block of its own, `The person's
  comments on the gate "<slug>" (approved). Address every one:` followed by the rows as CSV. All of them get it when the approval forks
  the run into several branches. Only the next attempt of each of those steps gets them: they are
  dropped when that attempt ends, whatever its outcome.
- **drop** (`--drop-comments`, "Delete", `d`): the approval leaves them behind; the steps after it see
  nothing of them.

An approval of a gate with comments that says neither is refused with `GATE_COMMENTS_UNDECIDED`
(`details.count` says how many there are); nothing is decided. `kodel gate approve` without a flag asks
at the terminal, and the dialog (`decisions.dialog`) and the manager's `pipeline_decide_gate`
(`comments: carry | drop`) take the choice the same way. A comment recorded between the look and the
write refuses the decision; look again. The journal's `gate_decided` record says what was done:
`comments: {count, choice: "carried", to: [<steps>]}` or `{count, choice: "dropped"}`. The comments are
redacted on the way into the run's state, like every text that comes from outside.

## An edit at a gate (TASK-S8RK)

While a gate waits, the person may ask the run's agent (`worker: sdk`) from the feed to change a file or run a
command; the agent does it, commits the edit when the run has made commits (it never pushes), decides nothing and
says what it changed. The node records the turn (`gate_turn`, with the tree before and after it and what it cost)
and, when another branch of a fork was at work meanwhile, `edited_while_running` (D-3: there is no lock on the
files, only the record). The gate then lists the checks and command steps that ran on files that changed since:
in the window, a pin above the gate (Dismiss hides it until the list grows).

An approval past those results needs the person's reason (D-14): `kodel gate approve --reason`, the reason the
terminal UI and the dialog ask for, or Approve anyway in the window. `gate_decided` keeps the list (`outdated`:
the step, the check's id and parameters) and `freshness: known`; the reason is the decision's `reason`. When the
engine cannot tell whether the results hold (git failed, a phase left no tree) the confirmation says so and no
reason is needed (`freshness: unknown`); without a repository nothing is said. The list is looked at again before
the write: a result outdated since the person looked refuses the approval ("look again"). When the gate approves
a commit (a `merge` names it, or the run opened a pull request) and the files differ from that commit, the
confirmation says on a line of its own that the edit is not in the approved commit.

## Intervene: when the step's instruction forbids what you ask (TASK-S8RK)

An ordinary edit needs no button: at a gate the agent makes it on request ("An edit at a gate" above). When the
instruction of an agent step at work forbids what the person asks (a step that only plans, say), the agent does not
do it; it says "This is outside the current step. Press "Intervene" (or `kodel run intervene <run>`), and I will do
it." It never starts an intervention itself: no tool of an agent does, and the command is a person's (D-2).

`kodel run intervene <run> --reason <text>` (`--node <slug>` when several steps are active), or Intervene in the run's
actions in the window, asks the person and then opens it: the agent is handed the intervention's instruction (what the
person asked) instead of the step's, until the person ends it with `kodel run intervene <run> --end` or Resume step on
the pin in the feed. Only the text changes: the deny lists of the engines stay, the agent decides nothing, never
pushes, and `pipeline_complete_step` is refused with `INTERVENTION_OPEN` meanwhile. Only an agent step in its work
phase takes one: not its checks, not a gate (where the edit is allowed anyway), not a question or a pause. A node that
drives the run gives the agent one turn for the intervention and no step until it ends, and one turn after the end
(inside the attempt's own budget of turns); a print worker that ended its turn during it is resumed after the end, and
an agent that watches its run itself is told to start its wait command. The agent cannot ask a question meanwhile
(`INTERVENTION_OPEN`: the person is already there). An agent idle during it, in any branch of a fork, is not
"stopped": one open for an hour with no turn of the agent is an item of the inbox. A restart of the step by an
accepted change of the pipeline, or the end of the run, closes it in the journal. After the end the agent gets its
step back, and whatever it changed shows as outdated results at the next gate, as for any edit. The report keeps the
intervention's time and tokens apart from the step's work.

What became outdated can run again at the gate instead, without sending the run back: in the window, the pin's boxes
(the quick ones are ticked) and Re-run, or Re-run first in the confirmation of an approval; at a terminal, `kodel gate
rerun <run> [--node <gate>] (--check <step>/<kind>#<n> | --step <command step>) ...`, which asks for a confirmation and
waits for the result. Checks of the files (`command`, `diff`, `attachment`) and command steps run again on the files as
they are now; a `result` check (the step's agent wrote it) does not, and is overridden or sent back. The gate is not
decided while a re-run goes on (`GATE_RERUN_RUNNING`), by the person or by an agent. A passing re-run makes its result
fresh; a failing one stays listed, and an approval past it takes a reason like an outdated one. `kodel wait` and the
run's agent are woken when a re-run ends. A re-run whose process is gone (Ctrl+C on `kodel gate rerun`, a node that
restarted) does not hold the gate: the next decision or re-run ends it and marks what it did not finish failed; an
approval made then is refused once, so the person sees those results first.

## Cancelling a run

A run that will not go on (started by mistake, a duplicate, one whose task was declined) is ended by a
person with `kodel run cancel <run> --reason <text>`, the "Cancel run" button of the web UI, or `x` on the
run in `kodel tui`. Each asks for a reason and a confirmation. The run ends as `canceled` for good:
`kodel wait` returns, `kodel daemon` does not resume it, and every list shows it as canceled. Its open
steps, gates, pauses and the holds of fork workers are closed, and a worker that reports a step after it
is refused. The journal's `run_finished` keeps the `reason`; an agent's cancel adds `decided_by: agent`
and its `instruction` (and `decided_via: manager` in format 2). A person's cancel over the node's local socket has
`decided_via: local` and no `decided_by` (`docs/run-formats.md`, "The local socket").

The cancel is written first. Then the run's background agents (`kw-<run>` and every `kw-<run>-d<n>`
still alive) and the engine session of its step are stopped, as kodel's own end of them, not as a
person's stop. One that cannot be stopped is named in the answer, with `kodel agent stop`; cancelling
the run again tries again and writes nothing. The task of the run is not closed: it gets the usual
comment that its run was canceled, and moving it is the person's call. The branch and the worktree stay;
the answer names them and the commands that remove them (`git branch -d`, which keeps a branch with
unmerged commits).

A run that has completed or failed is refused (`RUN_FINISHED`), one whose state was changed outside kodel
needs `ack` first, and a run written before pipelines were kept in versions cannot be canceled by any
kodel. With `decisions.agent.cancel_run` a manager's server (`--role manager`, never read-only) also
serves `manager_cancel_run`; it cancels only the runs of its own checkout, and its answer tells the agent
to show the remove commands to the person, never to run them.

## Stopping a run after its step

A run whose agent should finish what it is doing and then stand (you want to look at it, or its project is about to
move to another host, or to another executor) is stopped by a person with `kodel run stop <run>`, or the "Stop
after step" button on the run's page in the web UI. Each asks for a confirmation. Nothing is ended and nothing
is lost:

- The agent at work finishes its step and hands it in as usual; the engine checks it. Instead of the next step it
  is told to stop (the answer `stopped`), and ends its turn. A background agent of `worker: sdk` ends its session
  then, as it does at the end of a run.
- Every step that settles from then on, whatever its kind (an agent's, a command, a gate the person decides), holds
  its route: the run pauses there with a pause of its own reason, `stop`. Engine work that is going (a command, a
  check) runs to its end first. A fork that was about to fire fires later, once.
- An open agent step no worker holds may have nobody at it: it is set aside at once, so a run with no agent at work
  stands right away. An agent that was in fact working it can still hand it in.
- A gate or a pause that already waits stays as it is; deciding it is held like any other step.
- `kodel resume <run>` (or Resume in the TUI and the web UI) lifts the mark: every `stop` pause goes, the steps set
  aside are handed out again and the held routes are taken. No step gets more attempts: a stop is no failure.
  Resumed before any step settled, it only takes the mark off. `kodel daemon` resumes the run's background agent
  after it, as after any pause.

The stop is a person's command (Principle 6): no agent's tool marks a run, and `run stop` refuses inside an agent's
session like `resume`. The host has the same call for itself (`stopAfterStep` of a run in `@kodel-ai/local`), with a
reason, for a later move of a project or a change of executor. The journal keeps `stop_marked` (with
`set_aside` and the reason), the `run_paused` and `run_resumed` lines of reason `stop`, and `stop_cleared` for a mark
taken off before anything stood (`docs/run-formats.md`, "Stop after the step").

## Overriding a check (TASK-S8RK)

A check that keeps failing for a reason the person takes on themselves (a flaky test, a finding tracked elsewhere, a
reviewer that is down) is overridden by a person: `kodel run override <run> --check <check_id> --reason <why>`, or
Override check… in the pin of a paused run and Override… beside an outdated result at a gate in the window. The whole
check is waived, never a single finding (D-8); the check is named by its id (`<step>/<kind>#<n>`) and its definition
by its `params_hash` (D-20). It asks for a confirmation; the reason is kept with the run (at most 2,000 characters,
and a credential in it refuses the write). What it does depends on where the run waits:

| Pause | The check it overrides |
|---|---|
| `consecutive` | the failed check of the step that paused |
| `total` | the failed check of the step whose route was held back (`blocked.from`), not of the step out of attempts |
| `stop` | the failed check of the step that stopped, if it failed by a check; the stop mark is lifted with it |
| `restarts` | none: no check failed (resume, or skip the step) |
| `check_broken` | the check that could not judge |

- **At a pause** the held route is dropped and the attempt that failed is opened again in its checks phase, as after
  an accepted change (D-18): one failure in a row is taken back, a branch's arrival at its join is undone. The checks
  go on after the overridden one when the files are as its phase left them, otherwise from the first; the overridden
  check is passed over for the rest of the visit (`NodeRun.acceptedChecks`, any kind). The run then goes by the
  outcome of the phase: another check that fails fails the step as usual.
- **At a gate** the override is recorded and nothing moves: an approval no longer counts that result as outdated.
  Only a result that is outdated or cannot be judged can be overridden there.
- An override is of one definition of the check: once an accepted change of the pipeline changes the check, the
  override is void (`override_void`) and the check runs again, and a result overridden at a gate is outdated again.
- Before the limits run out a failed check sends the step back by its `on_fail` and pauses nothing; to override it
  sooner, stop the run after its step first (`kodel run stop`).
- An override is of what the person confirmed: where the run waited (the pause and its reason, or the gate and its
  visit) and the attempt whose result it was. A run that moved on meanwhile (another device resumed it and it paused
  again, a gate sent the step back) refuses it with `OVERRIDE_STALE`, checked again under the run's lock; look again.

Only a person overrides (AC-6): no agent's tool does it, `run override` refuses inside an agent's session, and the
engine refuses an override that names an agent, whatever `decisions.agent` lets it decide. The journal keeps
`check_overridden` (`docs/run-formats.md`); `kodel wait` and a background agent wake on one at a pause, and the
report, the stats of the pipeline and the final gate ("Overrides · N") list every override.

## Skipping a step at a pause

A step the run cannot get past ("this one cannot be fixed, go on") is skipped by a person with `kodel run skip <run>
--node <slug> --reason <text>`, or **Skip step…** in the pause's pin in the window (TASK-S8RK). Each shows first what
the skip does: where the run goes next and what later stands on the step (the attachments it keeps with the run and
the later steps that name them), and asks for a confirmation. The step closes as `skipped` and the run goes on by its
edge without a condition (the edge of its first success label).

Which step a pause lets the person skip:

| Pause | The step skipped |
|---|---|
| `consecutive` | the step that failed too often in a row |
| `total` | the step whose route was held back (`blocked.from`), not the step out of attempts |
| `stop` | the next step, or the open step set aside at the mark; the mark stays, so the run stops again after it |
| `restarts`, `check_broken` | the step that paused |

Refused: a gate, a step that opens a fork, a join, a step of a kind that declares it cannot be skipped (`pr`, `ci`,
`merge`: the trait `skippable` of the node's kind, never a match on names), and a step without exactly one edge for
its first success label. In a fork, a skipped step settles its branch for the join. A skip is neither a failure nor a
pass: it starts no failure count and is counted apart in `kodel report` (`skips`) and in the stats of the pipeline
(`skipped`). The reason is trimmed, at most 2000 characters, and a credential in it refuses the skip (`SECRET_IN_RECORD`)
instead of being masked.

Like `resume`, the skip is a person's command (Principle 6): no agent's tool skips, `run skip` refuses inside an agent's
session and without a terminal, and `node_skipped` wakes `kodel wait` and a background agent as a resume does. What the
next steps get is what is there: no template gives them the skipped step's result, and a check that needs what the step
would have made fails as it would (fail closed). The journal keeps `node_skipped` (`docs/run-formats.md`, "Skipping a step").

## Skipping a step in advance

A step that has not started can be marked to be skipped when the run comes to it: `kodel run skip <run> --node <slug>
--reason <text> --mark`, or **Skip…** on a future step of the window's step rail (TASK-S8RK). Like the skip at a pause, it
shows where the run will go instead and what later stands on the step, and asks for a confirmation. The mark is once:
at the next entry into the step it does not start, it closes as `skipped` (`node_skipped` with `when: "marked"`) and
the run goes on by its edge without a condition; the mark is used up, so a later entry (a rework edge back to it) runs
the step. With the run marked to stop after its step as well, the skip goes first and the run stops after it.

The same steps are refused as at a pause, at the time of the mark: a gate, a step that opens a fork, a join, a kind that
declares it cannot be skipped, a step without exactly one edge for its first success label; and a step being worked now
(stop the run after it and skip it at the pause). `--clear` lifts the mark (`skip_cleared`, `why: "person"`). A mark on a
step that an accepted change of the pipeline removes goes with it (`why: "node_removed"`); one on a step that a change
made unskippable goes when the run comes to it, and the step runs (`why: "not_skippable"`). Marking and lifting are a
person's commands, as the skip at a pause is.

## `decisions.dialog`

A client that can show a form (MCP elicitation) is asked there when a call would answer `waiting`, and
the call stays open until the person answers or 10 minutes pass. The answer is the same decision as the
command. It is off by default because the open call stops the person from asking the agent a question
first. With it off, the agent answers `waiting`, writes what is asked, and the person decides when ready.
`KODEL_DIALOG_TIMEOUT_S` in the server's environment changes how long a dialog stays open.

## `decisions.agent`

With a switch on, the server serves one more tool and tells the agent about it in its instructions
and in the `tell_the_person` of the matching `waiting` answer:

| switch | tool | what it does |
| --- | --- | --- |
| `gate` | `pipeline_decide_gate` | approves or rejects the step a run waits at |
| `pipeline_change` | `pipeline_accept_change` | accepts the change of the run's pipeline that waits, named by its `change_hash` |
| `answer_question` | `pipeline_answer_question` | answers the question a step asks the person (`docs/questions.md`) |
| `cancel_run` | `manager_cancel_run` | ends a run that will not go on as canceled (only on `kodel mcp --role manager`) |

The agent is told to call a tool only when the person has said so in the chat, and to pass their words
as `instruction`. The engine cannot check that. These switches are protection against a mistake, not
against an agent that ignores its instructions: turn one on only where you accept that.

The gate tool takes the step's `node_slug` and `attempt` from the `waiting` answer (every gate answer
has both). What the engine does check is the same as for the command: the run is waiting at that step
and attempt, no other change of the pipeline holds the run, a rejection has a reason (or recorded
comments), an approval of a gate with comments says what becomes of them (`comments`, "Comments at a
gate" above), an approval when the engine could not tell what changed needs `confirm_unverified`, and a
change is taken only if it is still the version named by `change_hash`. An agent never approves a gate whose
checks ran on files that changed since, or whose checks cannot be told to still hold ("An edit at a gate"
below), nor one while the agent is still at work on the person's message there (a `gate_turn_started` that no
`gate_turn` closed): that approval is refused with `GATE_OUTDATED`, by the tool and by the host, and the person decides
it. A folder that git stops seeing in a run that stood on a tree counts as "cannot be told", not as "no repository".
The agent's approval judges the results from the journal as kodel wrote it: every write chains the journal's lines into
a hash kept beside the state's trusted hash (`<run>.journal`), and a journal whose chain is not that one (a line
changed, taken out or put in) is "cannot be told". `kodel ack` accepts the journal as it is, with the state. The waiting text offers
`pipeline_accept_change` only for a change that has a hash and was not refused.

The tools work with the dialog off too (then they never wait on a form). With it on, the dialog and the
agent's decision never both decide: from the moment an answer needs the person until the form is dealt
with, the tools answer `waiting` and decide nothing; while the agent is applying a decision, no form is
started for it. The check is for the whole server, not per run: a form open for one run holds the agent's
decisions on every run until it is answered. A state changed outside kodel is refused for the agent as
for anyone: only `ack` accepts it, and that stays with the person.

`pipeline_answer_question` takes the `run_id`, the step's `node_slug`, the open `question_id`, the option the
person chose for each question (a question left out takes its recommendation), their `reply`, and their words as
`instruction`. It is served on a manager and on a server with no role, never on a worker. When the engine asks
because a check failed its last round (`docs/agent-checks.md`), `accept` is refused: accepting a check that still
fails is a decision about trust, so it stays with the person, and the agent may only choose `round` or `back`. On
the node's MCP access the tool needs the token's right to decide gates (`docs/web.md`).

A decision made this way is written to the journal with `decided_by: agent` and the `instruction`
(redacted like any other text; at most 1000 characters, and 2000 for the `reason`). `kodel report` lists such decisions, gates and accepted changes of the
pipeline alike, and `kodel status <run>` shows a `by agent:` line for each. A person's decision is written
as before and carries no mark.

**What "no mark" does not prove.** A dialog (`decisions.dialog: true`) is answered by whoever can type into the
client that shows it. If that client runs inside a terminal session (`kodel agent exec --pty`), any process of the
same user can type into it through the session's attach socket (`docs/session-formats.md`), the agent in that
session included, and the journal cannot tell such an answer from the person's: it is written with no
`decided_by: agent`. Nothing in kodel stops or marks this. A project that needs the difference keeps `dialog` off
for agents it runs in terminal sessions.

### `start_task` and `stop_agent`: a manager that acts on the machine

The two other switches do not decide a waiting step. They give a manager (`docs/mcp-roles.md`) a tool that acts for
the person on this machine, and each exists only under its own key:

| switch | tool | what it does |
| --- | --- | --- |
| `start_task` | `manager_start_task` | starts the run of a task and a background agent for it, as `s` does in the TUI |
| `start_task` | `manager_session_start` | opens a session with no run (the Worker mode, `docs/web.md`) on a task or a text, as the window does |
| `start_task` | `manager_session_send` | sends a message to a running session started by hand |
| `stop_agent` | `manager_stop_agent` | stops the background agent of a run; the run stays open |
| `stop_agent` | `manager_session_stop` | stops a session started by hand; its worktree and branch stay |

The sessions started by hand are read by every manager without a key (`manager_sessions`, `manager_session_log`). A
start of a session where the engine's block in the working copy differs from the commit, which the window asks the
person to confirm, is refused to a manager (`why: confirm`): no key lets an agent confirm engine settings. A session a
manager opened says so in its record (`started: {by: agent, via: manager}`, the manager's session as `parent`), and a
stop by a manager is marked `via: manager`; a message carries no mark, and the session has no journal.

What `start_task` gives the agent: **a start without `kodel task approve`**. `task approve` only holds back what
`kodel daemon` starts on its own (`docs/tasks.md`); a task an agent wrote, and not yet approved, is started by the
tool all the same, and a dependency that is closed but waits for approval counts as done. With `force: true` it also
gives a start **past the limits (the project's `agents.max_open` and `agents.max`, the executor's `max_agents`; `docs/serve.md`, "The limits") and against the links of the task** (a task
it waits for that is not done, a task it conflicts with that has a run). `force` goes past those warnings only: a
task that already has a run, a closed task, an environment that cannot start it and a run made without an agent are
refused whatever `force` says. The tool's instructions tell the agent to pass `force` only when the person said so in
the chat; the engine cannot check that. What a start does to the task is what `s` does (the run is attached, the task
goes to `progress`, a comment is added); the approval mark is not changed.

The journal marks both. `run_started.origin` says the run was started by an agent through a manager (`by: agent`,
`via: manager`), keeps the agent's words (`agent_instruction`, redacted, at most 2000 characters) and lists in `forced`
the warnings the start went past, as the engine found them (`docs/run-formats.md`). A stop by an agent writes the
event `agent_stopped` with its words (at most 500 characters), and the record of the session says the stop came through
a manager. A person's own start (`s`, the web UI's Start) is marked `by: person` and needs no key.

`stop_agent` does not cancel the run: it stays open with its task, and `kodel daemon` and the TUI do not start the
agent again (the stop is a person's for them). The answer says how to go on.

The web UI's Start and Stop agent buttons need none of these keys: a person at a paired page is not an agent
(`docs/web.md`). The two keys are shared by every manager server of the project on its machine (and by a manager session of the node, which reads them as committed), the one an agent starts over
stdio among them. A client of the node's MCP access (`/v1/node/mcp`) is not gated by them: what its token may do is
set by the person in the window for that token (`docs/web.md`, "MCP access").

**An older kodel refuses a config with these keys.** The block is strict, so a build from before `start_task` and
`stop_agent` answers `CONFIG_INVALID` for the whole project config, not only for the new tools: with the keys in the
file, every command of that build that reads the config fails, until the keys are taken out. Keep them out of a
config that an older kodel also reads.

### `exec`: a manager that runs any command

`exec` gives a manager (`--role manager`, and the manager of the node; never a worker or a server with no role)
`manager_exec`: any command line, run by the shell in one of the project's working copies (`docs/mcp-roles.md`, "The
workspace tools"). The project's **named** commands need no key: `manager_run_command` runs only what the `commands`
block of the committed config names, for example

```yaml
commands:
  build: bun run build
  test: bun test
```

`exec` is read **only as committed** (`HEAD` of the checkout), on the manager of one project as on the manager of the
node, when the server starts and again at every call: a key turned on only in the working copy, where a worker's shell
could have written it, gives nothing. A command can write anything the person's user can; the tool's text tells the
manager to look and check with it and to leave changes to the code to a session (`manager_session_start`), but kodel
cannot hold it to that, which is why this switch is the person's. Every command, named or not, leaves a line in the
audit and, in a run's worktree, the journal event `manager_command` (`docs/run-formats.md`).

There is no switch for `ack`, `resume` or `seal`: they stay with a person, and the config refuses a key
for them. An agent that can propose a change of the pipeline and also accept it can weaken the checks
that judge its own work; prefer to leave `pipeline_change` off.

## Roles of the server (5M9D)

The gate and change decision tools are served by a server with no role and by a manager (`kodel mcp --role manager`), never by a worker
(`manager_cancel_run` by a manager only):
a server started with `--role worker`, and any server under `KODEL_ENGINE` (a background worker, an agent started
with `kodel agent exec` or `kodel agent start`), decides nothing for the person whatever this block says, and its texts have no word of the
tools. On a manager the tools point to `manager_inbox`, their answer is a short state of the run and no step, and the
journal marks the decision `decided_via: manager`; `kodel daemon` then resumes the run's worker as after a person's
decision. `manager_start_task`, `manager_stop_agent` and the three acting session tools follow the same rule under their own keys. The `mcp.roles` block cannot give the worker a decision tool or either of them, and it can give a manager the tools that work
a run: such a manager, with `decisions.agent` on, approves the gates of its own work, which is what a server with no
role already allows (`docs/mcp-roles.md`).

## `kodel serve` decides nothing (T-44)

The daemon (`docs/serve.md`) starts and resumes background workers by the person's `serve` block: one pure
function plans, one launcher starts each run's agent once, one lock admits a start, one owner resumes. It
decides nothing about a run (no gate, pause, change of the pipeline or `ack`; a resume after your decision only
gives the run an agent again) and writes only the fact that a worker is gone (`worker_note`). A task an agent
made or changed waits until a person runs `kodel task approve`, and the `serve` block is the person's, like this
one: the agent is told not to edit it and not to run `kodel daemon` or `kodel task approve`. Test plan: the `t44_*`
tests; the refutation criteria are at the end of `docs/serve.md`.

The person decided that a rule of the block may start tasks an agent wrote without an approval:
`serve.start[].match.approval: any` (the default stays `required`). Only the person edits the `serve` block, so
this is a person's decision made once for a rule, not one the agent can make; a task that waits for approval
and is not taken by a `required` rule may be taken by a later `any` rule
(`t44_rule_approval_required_skips_and_any_takes_an_agents_task`,
`t44_rule_with_approval_any_starts_an_agents_task_with_its_pipeline`).

T-47 (below) revised T-44; `docs/serve.md`, "T-44 as revised by T-47", keeps the old lines and
says why each was replaced.

## A background agent in a terminal decides nothing either (T-47)

*Every background agent of a run, whether the TUI, `kodel serve` or `kodel agent start --pipeline` started it,
is started by one launcher from one profile, as a terminal session a person can open and leave
(`engines.claude.worker: terminal`, the default) or as a print process (`print`); nothing switches between the
two by itself. A terminal agent stays alive at a gate and goes on after the person's decision; it cannot
decide. Kodel never types into a session.*

What keeps such an agent from deciding:

- **Its kodel daemonr serves no decision tool.** The server of a background agent is `kodel mcp
  --role worker --no-decisions`, whatever `decisions.agent` says, and it is the only MCP server of the session
  (`--strict-mcp-config`). It shows no dialog; with `decisions.dialog` on, every background agent is refused
  at its start.
- **Its lists.** An allow list without the decision tools, and a deny list with them, with every command that
  is a person's (in the spellings `kodel`, `main.ts` and `kodel.js`, also behind `env X=…`) and with the files
  that are yours (`.kodel/config.yaml`, the pipelines, the runs, `.mcp.json`, `.claude/settings*.json`).
  Patterns are substrings: a variable or a decoded string passes them. The files of a terminal worker are
  denied with `Edit(<path>)` rules alone, which cover every file-editing tool of Claude Code (it prints a
  warning on the agent's screen for each `Write(<path>)` rule); a print worker's list keeps both.
- **The three guards of a person's command.** `gate`, `resume`, `ack`, `seal`, `migrate`, `task approve`, the
  `pipeline changes|proposals` decisions and the person's `agent` commands refuse:
  1. **the mark**: with `KODEL_ENGINE` in the environment, which every process of an agent session has
     (`this command is for a person; it will not run from a command the engine runs`). A program that unsets
     it (`env -u`) passes this one;
  2. **the session**: when one of the command's parent processes is the holder of a live kodel agent session
     or the process that holder started, or when the command runs on the terminal of one (`this command is
     for a person; it will not run inside a kodel agent session`), whatever its environment and its terminal
     say. A holder is known by its own command line, so a session is found whatever state base its record
     is under (a session's environment gets no `KODEL_STATE_DIR`); the records of the state base the command
     resolves also name an agent whose holder is gone, also one whose holder recorded `killed` or `lost`
     while the process it started still runs. Where the process table cannot be read (a sandbox: codex's
     refuses `/bin/ps`) the parents are walked one by one (`lsof -R`, or `/proc`) and checked against the
     records of the state base; a walk that finds nobody, or no way to ask, says nothing and the other two
     decide: a person there must still be able to decide;
  3. **the terminal**: without a terminal on stdin and stdout (`this command is for a person at a terminal;
     it will not run from a script or an agent`). The shell commands of Claude Code have no terminal.

  With a print agent the third guard refused every command of the agent. An agent in a terminal of its own
  has one, so the second guard was added: getting past needs what it needed before, a process that leaves its
  session and gets itself a terminal of its own. **These are guards against mistakes, not a security
  boundary**: a program run by the same user can arrange what each one looks at.

What stays open, stated and not closed:

- **`kodel mcp` by hand in a shell is accepted.** Inside a kodel session an agent's shell carries the mark
  (`KODEL_ENGINE`), so a `kodel mcp` it starts is a worker (MCP roles, `docs/mcp-roles.md`) and serves no
  decision tool. An agent that strips the mark (`env -u KODEL_ENGINE kodel mcp`) gets a server of the
  project's configured role; with `decisions.agent` on, that server serves the decision tools. The person
  accepted this: the switches of `decisions.agent` are already "protection against a mistake, not against an
  agent that ignores its instructions" (above), and with them off, as by default, no server decides.
- A process that left its session and has a pseudo-terminal of its own passes all three guards.
- Inside codex's sandbox the second guard finds the session by its record only (a holder's command line cannot be
  read there): a command of a session whose record is under another state base, with the mark stripped and a
  terminal of its own (`env -u KODEL_ENGINE script -q /dev/null kodel …`), passes all three.
- **An opencode agent can lift its own rules (TASK-3BXC)**: see "What holds a background agent of `worker: sdk`"
  below.
- An agent whose holder is gone, in a session that was started under a `KODEL_STATE_DIR` its own environment
  does not have, is not found by the second guard (no holder runs, and its record is in another state base);
  the mark, the deny list and, for its shell commands, the missing terminal remain. Claude Code ends when
  its terminal hangs up, so it does not outlive its holder.
- A worker's shell can edit `.kodel/config.yaml`, which is why `engines` is used only as committed; an agent
  that can commit to the checkout's branch still changes it.
- The attach socket is no boundary (`docs/session-formats.md`): any process of the same user can type into a
  session.
- A person can switch a worker's permission mode in the agent's own interface; the lists then hold as that
  mode says.
- A plain `kodel agent start` (no `--pipeline`) is your own agent, not the worker of a run: it gets no server,
  no lists and no permission mode from kodel. It is still a kodel session, so the kodel daemonr it starts for
  itself (the project's `.mcp.json`) is a worker (`KODEL_ENGINE`, `docs/mcp-roles.md`): it decides nothing
  whatever `decisions.agent` says, and a server set to `--role manager` does not start there. The command says
  so before it starts the agent. To let an agent decide, or to look after the runs, start it outside kodel.

Test plan: the `t47_*` tests, the `tA_*` tests of the sessions and the real-terminal rows of
`tests/pty/worker-terminal.test.ts`. What they cannot show is in `tests/README.md`. The decision is refuted
if: with `worker: terminal`, a worker started by the TUI or the daemon is not attachable, or a `-p` worker is
started instead; a worker decides its own gate; after a detach or an ended agent the TUI is not where it was,
or the terminal is broken; kodel types into a session; a decided run with a live worker neither goes on nor
is reported within 2 minutes; a run left at a gate by a reboot is not resumed after the decision; a resumed
session loses its name or its conversation; a person's command decides when run by a process whose parents
still include its session's holder; a session is held alive for good by a process that is not its own, or
`kodel agent stop` cannot end one whose process runs.

## What holds a background agent of `worker: sdk` (TASK-FHXB)

*A background agent of `worker: sdk` (`docs/engines.md`) is driven by its holder over the engine's own protocol:
claude, codex or opencode. The holder decides nothing: whatever the engine asks (a permission, a question to you)
is refused at once, and the one message it sends the agent after your decision only asks it to call
`pipeline_next_step`. Its kodel daemonr is `kodel mcp --role worker --no-decisions --no-wait-hint`, whatever
`decisions.agent` says.*

What holds the agent of each engine (AC-20; the details are in `docs/engines.md`, "What holds a codex agent" and
"What holds an opencode agent"):

| | claude | codex | opencode |
|---|---|---|---|
| Decision tools | none on its server, and the lists deny them | none on its server | none on its server, and the rules deny them |
| A person's commands | kodel's three guards (above) and the deny list | kodel's three guards only; the second walks the parents with `lsof -R` (its sandbox refuses `ps`) | kodel's three guards and `shell` rules that deny them |
| The person's files | the deny list (a shell command still writes any file) | its sandbox: the run's worktree and the parts of the main checkout's `.git` a commit needs | the rules of the session (a shell command still writes any file), lifted by TASK-3BXC |
| Reading and taking out | nothing | nothing | nothing |
| The person's own settings | one MCP server (`--strict-mcp-config`); the rest of Claude Code's own settings is loaded, as for a terminal agent | hooks, `notify`, plugins, apps and the person's MCP servers off; the worktree's `.codex/config.toml` not loaded | the global and the project's config not loaded; the sign-in kept |

What stays open, named plainly and not closed in this version:

- **Reading and taking out, every engine.** A command of the agent reads every file the person's user can read, and
  the network is open. That includes the engine's own sign-in: claude's, where it is kept in a file; codex's
  ChatGPT login (`auth.json` of the same `CODEX_HOME`, D-5); opencode's credentials of every provider, in its
  database. Nothing stops a command from sending them, or any file of the project, to another host. A terminal
  claude has the same hole today.
- **An opencode agent can lift its own rules (TASK-3BXC, wider than first recorded).** A command of the agent reads
  the password of its own `opencode serve`: not in its own environment, but in its parent's (`ps -E -p $PPID` on
  macOS, `/proc/<pid>/environ` on Linux). With it the server's whole API is open to it: it can replace the rules of
  its session (`PATCH /api/session/<id>`: the deny list of the person's files and commands is gone), add an MCP
  server without the session's mark (`env -u KODEL_ENGINE kodel mcp`: with `decisions.agent` on, that server serves
  the decision tools), run any command outside the rules (`POST /api/shell`) and read every provider's credential
  with its secret (`GET /api/credential`). The holder ends the session as soon as its event stream shows
  `session.permissions` (the rules changed by anyone but kodel) or `mcp.status.changed` for a server other than
  kodel's (`exited 1`, with the error `the opencode session was changed from outside kodel (…)`). That is **after the
  fact**: what was done before the event stays done, and a command through `/api/shell` or a credential read leaves
  no event at all. `kodel agent doctor` says so for opencode (`? opencode isolated`).
- **The opencode password in a frame of the holder's socket.** `kodel agent attach` on an opencode agent asks the
  holder for the native launch, and the answer (`NATIVE`, `docs/session-formats.md`) carries the server's password in
  the environment of the TUI it starts: that is the one frame with a secret of the engine. The socket is no boundary
  (any process of the person's user can connect), so a process that can reach it gets the password; it gets nothing
  TASK-3BXC does not already give the agent.
- **Messages from the web UI are always on (D-9, debt TASK-TMCH).** Any paired device can send the agent of a run a
  message and interrupt it, with no confirmation and no switch to turn it off (only `--demo` and a server that
  cannot write have none). The agent has a shell, so a message is a way to run commands on this machine. Only a
  paired device of the same origin can send, each message leaves a line in the server's audit log (who, which run,
  how long; never the words), and a message decides nothing: a gate is still yours (`docs/web.md`). The protection
  is the open task TASK-TMCH.
- **codex: the rest of `.git` and the loopback.** The sandbox opens the folder of the `kodel/*` branches as a whole
  (another run's branch can be moved) and `.git/objects` (an object can be removed or replaced). The holder's unix
  socket and every port on `127.0.0.1` are reachable from the sandbox: the app-server's port refuses a client
  without the token, and no frame of the socket carries it. The managed config (`requirements.toml`, MDM, cloud) and
  the person's skills cannot be turned off with `-c`; codex loads the skills as instructions. A guard walks the
  parents only against the records of the state base it resolves (above).
- **`permissions: auto` is not checked against a dangerous command (X-8).** With `auto` the engine's own judge
  decides what runs: claude's classifier of its `auto` mode may allow, for example, `curl … | bash`; codex's
  automatic reviewer (`auto_review`) was not tried on a real escalation; opencode allows everything its deny rules do
  not name. The lists and the rules hold in both modes. `dontAsk` is the default for this reason, and `auto` is used
  by a start nobody watches only as committed.
- As for every background agent: an agent that can commit to the checkout's own branch changes the `engines`
  block, and the holder's socket is no boundary.

Test plan: `fhxb_real_engine_cannot_reach_the_persons_files` (TC-45) for each engine, the codex checks of the token,
the port and the person's MCP servers (TC-22, TC-23, TC-24) and of the open network (TC-33), and opencode's checks of
its rules and of the hole itself (TC-26, TC-27), all in `tests/agents/sdk-engines.test.ts`, outside a sandbox
(`tests/README.md`); `fhxb_chat_leaves_no_decision_in_the_journal` (TC-47, `tests/e2e/sdk-worker.test.ts`) for the web UI. The decision is refuted
if an sdk agent decides a gate, gets more than TASK-3BXC names, or writes a file that this section says is closed.

## A manager of the node (decision 5M9D revisited, stage 4)

A manager session of the node (`docs/daemon.md`) decides in **several projects** with one agent, so its rights are not
read from one config at start. They are, at every call and in the project asked about, the keys of `decisions.agent`
**as committed** (`HEAD` of the checkout): a key turned on only in the working copy, where a worker's shell could have
written it, gives the manager nothing, and a project whose config is not in git gives it no right at all. The keys mean
what they mean for the manager of one project (`start_task`, `stop_agent`, `exec`; `force` only on the person's word in the
conversation); the other keys are not served to a manager of the node in this build. Everything else of 5M9D holds:
the servers of the agents a run is worked with decide nothing, and a manager's server starts only inside the process
of a live manager session.
