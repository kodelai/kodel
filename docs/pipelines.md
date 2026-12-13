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
file is, so a change never reaches a run in flight. A pipeline kept on the machine is not in the run's worktree, so the
question "the working version or the committed one" (`pipeline.uncommitted`) is never asked for it.

## Versions

The node keeps a version of a pipeline each time the person saves it in the window or accepts an agent's proposal of
it: the text, who (`person`, or `agent` for a proposal the person accepted) and when, with the summary given. A file
changed by other means (an edit by hand, a checkout) has no version until the next save, which first keeps the text it
replaces (`before`). The versions are under the project's folder of the state base
(`pipeline-versions/<name>/`), whatever the place of the pipelines, at most 200 of each.

## The window

**Pipelines** in the left column, with the number of the agent's proposals that wait.

- **The list**: the proposals that wait, then, per project, the pipelines in the order the project's rules give them a
  task (`serve.start`, `docs/serve.md`: the first rule that fits takes it), each card with its place, the engine of
  its rule (claude when the rule names none) and what it takes in words; the pipelines no rule names follow, and a
  line under them says what happens to a task no rule takes (no rule and one pipeline: it takes every approved task;
  no rule and several: none starts on its own; `start: []`: none). A queue that is paused or a node whose autostart is
  off is a banner over them, a config that does not read is a banner with its reason. A file that does not read as a
  pipeline shows the engine's reason. A project with no pipeline shows what a pipeline is, the three roles (the agent
  does, you decide, kodel checks by itself) and the four starts with a preview of each.
- **A pipeline** (**Diagram**): over the diagram, **Runs with** (the engine of the rule that names the pipeline,
  claude without one; the model and the reasoning are the engine's own until a pipeline keeps its lead agent) and
  **Takes a task** (the rule in words and its place); a click on either lists every rule of the project in order.
  These two only read for now: the rules are changed in the project's config. Under them, how many places the person
  decides, how long a usual run takes and how much of it waits for them, and how many reviewers look at the agent's
  work. The diagram is one block per step, in the order a run goes, in one row scrolled sideways (a column on a phone):
  the step's title (`name`, else the slug), the one line of its `description` (one line, at most 200 characters, words
  only: changing it redoes no work, and the changes per step of a review do not list it; the diff does), who does it
  by colour (the agent, the person, kodel), and chips for its engine and model, its reviewers (checks of kind
  `agent`), kodel's other checks, its report (`reports`) and, with runs behind it, its median time and how often it
  fails. A step reached only on an outcome, or beside the main path at a fork, says so. The ways back and the ways on
  an outcome are arrows under the blocks, each labelled with its outcome (`rejected`, `failed`); the arrows of the
  chosen step stand out. A `+` between two
  blocks adds an agent step, a check by kodel (a command) or the person's approval there; a check or an approval gets
  its way back to the step before on a failure or a rejection. Choosing a step opens its window on the right, in tabs
  by its kind: an agent's **Basics** (title, line, engine, model, context, where each outcome leads, limits,
  history), **Prompt**, **Report** (each report's file, language and skeleton), **Reviewers** (what each checks, its
  engine, model, rounds and the values that send the step back) and **Checks**; the person's **Basics**, **Message**
  (the question and what they are shown) and **Answer**; a command's **Basics** and **Checks**; kodel's own steps
  (`pr`, `ci`, `merge`) and a plugin's kinds their **Basics** only, read as they are. A step can be duplicated or
  removed there; moving it, resetting it to its template, adding a reviewer in the form and the reasoning of a step
  are shown as coming in the next stage.
- **YAML** and **History**: the text, and the versions the node keeps, each with what restoring it would change.
- **Edit** starts a draft, and so does the first change in a step's window or a `+` of the diagram. The step's window
  is a form and the YAML an editor; both change one text.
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
- **New pipeline** starts with a choice of four ways, as big cards: **From a template** (the pipeline's screen with the
  templates as big cards over the diagram, on a ground of their own: **Plan first**, the base; **Quick fix**, without
  the plan; **Careful**, with two reviewers of each; a click starts from another one, and each keeps its changes), **With the agent** (what the agent will do, and the message to it at the
  bottom of the screen, as on the manager's screens; its proposal waits in Pipelines), **From scratch** (one step)
  and **A skill** (one agent step whose prompt is the person's own text, written in a field instead of the diagram).
  The choice opens the pipeline's own screen in its new state: the head holds the name (a field, its start's name
  until the person writes one), for a start that is not a template a link back to the choice, Reset when the start
  was changed, and the
  lead agent (`claude · <model> · <reasoning>`; a click shows the engines of the node with their models and
  reasoning: shown, not kept yet, until a pipeline keeps its lead agent). Then the diagram, changed as on any pipeline;
  a template's check says its command as an example to replace. There are no bars and no summary yet. Each start keeps
  its own draft: changes made to one are still there when the person comes back to it. **Create** saves the first
  version at once (`POST .../pipelines`), refused with the engine's reason while the draft has a problem, and the
  screen is then the pipeline's own. **Discard** drops the drafts of every start.
- The header of a run's feed names its pipeline as a link to it.

## Who decides

The person: a save and an accept are calls of a paired device (`docs/web.md`, "The pipelines of a project"), and no
agent tool reaches them. The agent proposes, outside a run with `pipeline_propose_change` without `run_id`, and never
writes a pipeline file itself, in `.kodel/pipelines` or in the node's folder. A save refuses a text that has something
that looks like a secret: the window shows texts redacted, and what is shown redacted is not edited there.
