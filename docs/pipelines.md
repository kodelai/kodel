# Pipelines in the window

A pipeline is the way a task goes in a project: the steps the agent does, the checks the engine runs on its work, and
where the person decides (the format: `examples/pipelines/feature.yaml`, and `pipeline_docs` for the agent). This page
says where a project's pipelines are kept, how the person sees and changes them in the window (the desktop app and the
web UI), and who decides what.

## Where pipelines are kept

A project's pipelines are kept in one of two places, a setting of the project on the node's machine
(`pipelines.store` in its settings, `docs/tasks.md`, "Where tasks are kept"; the Pipelines section of the window's
settings):

| `store` | Folder | A save |
| --- | --- | --- |
| `home` | `<state base>/projects/<project_id>/pipelines` (or `checkouts/<key>/pipelines`): with the project's settings | needs no commit; the node keeps each version |
| `project` | `.kodel/pipelines` of the repository | writes the file in the working copy; the node commits nothing, the person commits it like any other change |

When the person has not chosen, the node finds the place: the repository's `.kodel/pipelines` when it has pipelines and
the folder under the state base has none (a project set up before this setting), else the state base. So a new
project keeps its pipelines on the machine, and a project with committed pipelines keeps them where they are until the
person chooses. Choosing a place moves nothing by itself: the files of the other place stay there and are not used.
When the new place has no pipeline and the one left has some, the window offers to bring them over at the switch
(`bring` with `pipelines.store`): it is the person's choice, and the node copies the files when the settings are saved,
never into a place that already has pipelines. A copy into the repository is a change of its working copy, left for the
person to commit.

The engine reads the place at every call (`LocalPipelineHost`, `pipeline-store.ts`): a run, `pipeline_list`,
`pipeline_resolve` and an accepted proposal all use it. A run keeps a copy of the pipeline it started with, wherever the
file is, so a change never reaches a run in flight. `pipeline_resolve` says where it read the file (`source`: `store` and path, or the run's snapshot), so an agent knows whether the pipeline it reads is on the node or in the repository; its answer is the text (`yaml`, `version`, the list `nodes`), and `node` gives the lines of one step, which keeps it short. A pipeline kept on the machine is not in the run's worktree, so the
question "the working version or the committed one" (`pipeline.uncommitted`) is never asked for it.

## Versions

The node keeps a version of a pipeline each time the person saves it in the window or accepts an agent's proposal of
it: the text, who (`person`, or `agent` for a proposal the person accepted) and when, with the summary given. A file
changed by other means (an edit by hand, a checkout) has no version until the next save, which first keeps the text it
replaces (`before`). The versions are under the project's folder of the state base
(`pipeline-versions/<name>/`), whatever the place of the pipelines, at most 200 of each.

## The window

**Pipelines** in the left column, with the number of the agent's proposals that wait.

- **The list**: the proposals that wait, then a card per pipeline (its description, a strip of its steps, how many
  runs go on it), and a file that does not read as a pipeline with the engine's reason.
- **A pipeline**: its steps as a diagram from the top down; each step's block says its title (`name`, else the slug)
  and the one line of its `description` (one line, at most 200 characters, words only: changing it redoes no work, and the changes per step of a review
  do not list it; the diff does). The main path (the first step, then each step's way on
  its success) is the first column; the other branches of a fork stand beside it on the same rows; a step reached on
  another outcome stands to the right of the step it comes from. A way back to an earlier step is a mark on the step
  (`↺ impl`), and a line only for the chosen step. With runs behind it, each step says its median time and how often
  it fails (over the runs of its present definition). Choosing a step opens its window on the right: its prompt or
  command, its checks, where each outcome leads, its limits and its history. A step's reports (`reports`,
  `docs/attachments.md`) are not shown yet; a form changes them in the text as a block list, the skeleton a `|` block.
- **Stages** (F2): in a pipeline that declares them, each stage is a band behind its steps with its name at the right
  edge, and the legend names each stage and the roles that own it; a step with an owner of its own says the role on
  its block. The step's window says its stage and who decides it, and in a draft its form has a **Stage** select and an
  **Owner** field (empty: the stage's owner). A step added after another is in that step's stage.
- **YAML** and **History**: the text, and the versions the node keeps, each with what restoring it would change.
- **Edit** starts a draft. The step's window becomes a form (the prompt, the context, the model, the checks' failing
  values, where each outcome leads, a step added after it or removed) and the YAML an editor; both change one text.
  The node makes a form's change in the text itself, at the place the YAML parser gives (`editPipelineText`), so that
  the comments, the blank lines and the alignment stay, and the diff shows only that change. Every version of the draft
  is checked by the engine's own validator (`POST .../pipelines/check`), the one a run starts with: the problems are
  shown at their line and on their step, and a draft with a problem is not saved. **Review and save** shows what
  changes per step and the diff, then saves (`POST .../pipelines`), refused when the pipeline changed since the draft
  began. A draft is kept in the page's storage until it is saved or discarded.
- **A proposal** of the agent: its summary, what changes per step, the commands it would run that are new, and the
  diff; **Accept** writes it as shown, **Discard** drops it, **Edit first** opens it as the person's draft.
- **Asking the agent**: the box under a pipeline starts a session of the agent in the project (the Worker mode,
  `docs/web.md`) that proposes the change with `pipeline_propose_change`; the proposal then waits in the list.
- **New pipeline**: designed by the agent (`/kodel-design`, a session of its own), from a template, from a copy of one
  of the project's, or empty; it is a draft until saved.
- The header of a run's feed names its pipeline as a link to it.

## Forks and subagents

Several edges with the same `from` and `when` start branches that run at once and meet at a `join: all` step
(`examples/pipelines/fork.yaml`; the rules are in `pipeline_docs`, pipeline-spec, "Forks"). How the agent works the
steps that are open at the same time is set per project:

| Setting | Where | Default | What it does |
| --- | --- | --- | --- |
| `agents.subagents` | the project config | `auto` | `yes`: one subagent (worker) per open step; `no`: one step after another; `auto`: in parallel only when the agent says it can start subagents |
| `agents.claim_ttl_s` | the project config | 900 | how long, in seconds, a worker's hold on its step lasts unless it renews it (1-86400) |
| `agents.max_parallel` | the project's settings at the host (`docs/serve.md`) | 8 | how many steps may be worked at once (1-64); the others wait their turn |

The engine still checks every step itself; a worker's hold only keeps two workers off one step.

With `auto`, until the agent has said what it can do, the answer that hands out the open steps one by one tells it how:
if it can start subagents, it calls `pipeline_next_step` again with `subagents: {can: true}` and the steps are handed out
to workers; if it cannot, it carries on one step at a time. With `no` it is not asked. The running server keeps what the
agent said, the run's files do not: after the server restarts, the steps are handed out one by one until the agent says
it again.

## Stages and owners

A team splits a pipeline between roles (F2): the plan belongs to analysts, the development to developers, QA to
testers. The pipeline names its owner (`owner`, a role or a list of roles of which any one will do) and its stages
(`stages`, each with an `id`, a `name` and an `owner`); every node then names its `stage`, and a node may name its own
`owner` (a review gate a lead decides inside the developers' stage). The format and its rules are in `pipeline_docs`
(topic `stages`) and in `examples/pipelines/feature.yaml`.

- **Who owns a step**: its own `owner`, else its stage's, else the pipeline's (`ownersOf`). With no `stages` the whole
  pipeline is one stage, `main`. With no owner anywhere nobody is named, and the host's policy decides.
- **What the owner of a step does**: decides its gate, answers its questions, deals with its problems, and approves a
  change of it.
- **A change of the pipeline names the roles that approve it** (`changeRights`, worked out on the version before, so
  nobody grants himself a part by naming his role in the text he changes): the stage of each step that changes, is
  added or removed; the owner of a step with its own `owner` for a change of it, of an edge into or out of it, and of
  a change that opens a way around it (a gate, or a step with its own owner, that stood in front of a step no longer
  does); and the pipeline's owner for the structure (the stages, who owns what, a step moved to another stage, an
  edge between stages, the pipeline's own fields). A change of the pipeline's own owner, and a new pipeline, need the
  host's right to administer the project besides.
- A change of a step's stage or owner redoes no work and is no change of its definition (a result keeps it), but it
  is a change of the pipeline: a run takes it wherever it stands, a finished step included.

A role is an opaque name: the engine never interprets it, the host knows who holds it. On a node every role is the
person, so nothing here asks a person on a node anything more than before. Kodel Server checks the project roles.

**Where it is checked.** In one place, the decision of the run (`decide`, under the run's lock), so a command, the
node's API, a dialog and an agent the project lets decide all go through the same check (`checkRoles`). The host puts
the roles of whoever acted on the event (`Decider.roles`, or `AgentDecision.roles` for an agent that decides for its
person), or says that its people hold every role (`EngineOptions.personRoles: "all"`, which the node sets). What each
event needs (`requiredRoles`; every group required, any role of a group enough):

| Event | Roles |
|---|---|
| a gate, a question, a skip or a mark to skip, a re-run of results at a gate | the owners of the step (a re-run: of the gate and of each step re-run) |
| a resume, an intervention | the owners of the step it names, or of the only step that waits or works; else as a stop |
| an override of a check | the owners of the step of the check, and of the gate it is overridden at when that is another step |
| a stop after the step, a cancel | the owners of the stages the run is in now, or the pipeline's owner |
| an acknowledgement of a change outside kodel, a task linked by a person | the pipeline's owner |

A part with no owner named asks nothing. An event that needs a role and names none is refused, as is one whose person
holds none of the roles: `ROLE_REQUIRED`, with `required_roles` in its details. Whether the pipeline's owner may act
for any stage is the host's setting (`pipelineOwnerActs` on the event), never the pipeline's text. The journal keeps,
on the record of the decision, the role the person acted in (`role`, and `roles` when the event needed several
groups) and `as` (`owner`, or `pipeline_owner_override` when the host's setting let them act); where every role is the person
(a node) nothing is written.

**Approving a change by groups.** A change of a pipeline, in a run or outside one, is approved group by group: each
approval is of one group (`GroupApproval`: the group, the role, who, when), and it holds only for the text it approved
(`base_hash`, the pipeline it was made against, and `change_hash`, the text proposed): another version of the proposal,
or a pipeline that changed under it, starts the count again (`pendingGroups`, `approvalsOf`, `fullyApproved`). The
change of a run's pipeline (`pipeline_accepted`) carries the approvals other people gave (`approvals`) and the person
who accepts (`decider`); the check asks the groups no approval covers yet, plus the right to administer the project
when the change names another owner of the whole pipeline (`Decider.admin`), and the journal keeps the approvals on the
`pipeline_accepted` record. A proposal outside a run has an id, new each time (the inbox names it by it), and the node's
API lists the groups that approve it (`approval` of a proposal). On a node the person holds every role, so one Accept
approves every group and nothing else changes: a save of the window is never turned into a proposal there.

**Where a person and an agent read who decides.** Where the pipeline names who owns a step, the agent's `waiting`
answer at its gate, question or pause has `stage` and `roles` and tells the person which role decides it; an item of
the inbox about it (`manager_inbox`, `kodel monitor`, the node's API) has the same two fields, and its event id does
not change (the stage is a property of the wait, not its key). The node's API gives a pipeline's `owner`, `stages` and
`handoffs` (the edges between stages) and each step's `stage` and `owner`; the feed of a run gives each step its
`stage` and the run its `stages`, and a gate the roles of its owners. Whether the viewer may decide is the host's to
say (`canDecide`): on a node it always may.

## Who decides

The person: a save and an accept are calls of a paired device (`docs/web.md`, "The pipelines of a project"), and no
agent tool reaches them. The agent proposes, outside a run with `pipeline_propose_change` without `run_id`, and never
writes a pipeline file itself, in `.kodel/pipelines` or in the node's folder. A save refuses a text that has something
that looks like a secret: the window shows texts redacted, and what is shown redacted is not edited there.
