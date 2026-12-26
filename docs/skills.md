# Skills

A skill tells an agent how to do a kind of work: how migrations are written in this project, the checklist of a
review, how a stand is set up. It is a folder with a `SKILL.md` in the open Agent Skills format (a frontmatter with
`name` and `description`, then the instructions), and any files the instructions refer to. claude, codex and opencode
all read the format; kodel gives a skill to each of them its own way.

A skill is text an agent follows. Kodel never runs a file of a skill: a script in its folder that an agent runs is an
ordinary command of that agent, in its sandbox. Something kodel itself must do is a tool of a plugin, not a skill.

## Where skills come from

| Source | Where it is kept | Who changes it | A pipeline names it | An agent calls it |
| --- | --- | --- | --- | --- |
| The project | `<project folder>/skills/<name>/` under the state base, or `.kodel/skills/<name>/` in the repository (`skills.store`) | a person; an accepted proposal | `project.<name>` | `/<name>` |
| The node | `<state base>/skills/node/<name>/` | a person; an accepted proposal | `node.<name>` | `/<name>` |
| Kodel | the build (`packages/cli/src/skills/registry.ts`) | a release of kodel | `kodel.<name>` | `/kodel-<name>` |
| A plugin | the plugin's folder (`skills` in its manifest, `docs/plugins.md`) | the plugin's author; the person's trust | `<plugin>.<name>` | `/<plugin>-<name>` |

The place of the project's skills is the person's choice (`skills.store`), the state base when not chosen; it is
never found from the repository, so a commit cannot move it. Kept in the repository, they are read from the committed
`HEAD`, never from the working tree, and a committed version is given only once a person accepted it: an agent of a
run can write and commit those files. A version that waits is listed with "Needs your review" (the Skills section of
the project's settings, `kodel skill ls`); `kodel skill accept <ref>` or Accept there takes it. An accepted proposal
written into the repository is accepted already.

A skill's own name is lowercase letters, digits and single dashes, 2 to 41 long; `kodel-` starts only kodel's own.
The frontmatter's `name` is the folder's. Its `description` is what an agent reads to decide when to open it, and what
the `/` menu shows. `roles: [worker, manager]` says who is offered it (`worker` when absent); `explicit: true` keeps it
from every implicit grant (below).

The rules of a folder: at most 200 files and 1 MB, text only (a binary file cannot be checked for secrets), no links,
no path out of the folder. A text that redaction would change is refused rather than redacted: an agent must be given
the words the person read, under the version they have. A folder that breaks a rule is left out and named
(`kodel skill ls`, the Skills section of the project's settings).

Kodel's own skills are `design` (design a pipeline and propose it), `run` (run a task through a pipeline), `plugin`
(develop a plugin of the node), `automation` (a manager works out an automation with the person and proposes it; given
only to a manager a person talks to, `docs/automations.md`) and `analyze` (a manager audits the runs, reports and makes at most three proposals; made
to be started by an automation, `docs/automations.md`). They are `explicit`: a step of a run gets one only where its pipeline names it.

### Which source wins a name

When two sources give an agent the same name, the one earlier in `skills.precedence` of the project's settings wins:
`project`, `node`, `plugin`, `kodel` unless the person set another order. The one that lost is not given and is named
with the one that won.

## The project's settings

The `skills` block of the project's settings is the person's (under the state base, out of an agent's reach):

```yaml
skills:
  store: home            # or project: .kodel/skills in the repository; absent: found
  precedence: [project, node, plugin, kodel]
  disabled: [node.old-review]
  engine_builtin: true   # worker sessions keep the skills their engine ships
  personal: true         # worker sessions keep the person's own skills
```

`personal` covers `~/.claude/skills` and the like, and the engines' folders of the repository (`.claude/skills`,
`.agents/skills`, `.opencode/skills`, where `kodel init` puts `kodel-run` and `kodel-design` for the person's own
agent). What each engine can turn off:

| | the person's own (`personal: false`) | the engine's own (`engine_builtin: false`) |
| --- | --- | --- |
| claude | `--setting-sources project,local`: the user's settings are not read, their skills nor anything else of them (an `env`, an API key helper) | not supported |
| codex | not supported | not supported |
| opencode | off already in kodel's sessions (`OPENCODE_DISABLE_CLAUDE_CODE`, an empty config folder) | not supported |

## A skill in a pipeline

The `skills` field of a pipeline and of its agent steps works as `tools` does (`docs/connectors.md`): entries in order,
masks with `*`, `!` takes out what was added before, `"!*"` first starts a step from nothing, `{ use, optional }`.
With no `skills` anywhere a step is given every skill of the worker's catalog that is not `explicit`.

```yaml
skills: ["project.*"]

nodes:
  - slug: implement
    kind: agent
    prompt: Implement the plan.
    skills: ["!project.noisy", { use: project.migrations, invoke: true }]
```

A skill is given in one of two ways:

- **issued** (the default): the step's answer names it, with its description; the agent reads it with
  `pipeline_skill_read` when it helps. It is a recommendation.
- **invoked** (`invoke: true`): the step's answer carries its whole text, at every attempt, and the agent follows it
  as part of the step.

`invoke` names one skill, never a mask. A step kind of a plugin hands its own skills invoked (`steps[].skills` of its
manifest).

### What a run does

- **At its start** a run pins every skill its steps may be given: the version (the sha256 of the folder) of each, put
  in the store (`<state base>/skills/store/<hash>.json`), which keeps every version any run names and never removes
  one. A pipeline that names a skill no source has, and not as `optional`, refuses the start (`SKILL_UNAVAILABLE`)
  before anything is written. `run_started` and the run's state keep the pinned list.
- **At each step** the answer of `pipeline_next_step`, `pipeline_take_step` and `pipeline_complete_step` gives the
  step's skills from the pinned versions (`skills`, `skills_instruction`). This is the one way for every agent that
  drives a run: an sdk, print or terminal worker, a fork worker and the person's own agent alike.
- **`pipeline_skill_read`** gives a skill the run pinned and an open step of it is given: `SKILL.md`, or one of its
  files (`file`), by name or by the name the agent sees, read from the store.
- **What is kept**: the served record of a step (`served/*.json`) and its `step_served` line name the skills by
  version, never their text. A skill changed after the start does not change what the run gives; a pipeline changed
  during a run that names a skill it did not pin gives that skill to nobody.

### The history

`history_stats` has a `skills` block, counted from the `step_served` lines (so on a run that keeps prompts,
`history.prompts`, the default): for each skill, the runs and attempts that had it, how many were invoked, how many
failed, how many steps passed at the first attempt with it, and the same per version. A change of a skill can so be
judged from the runs on each side of it.

## Sessions

A session with no run (the Worker mode of the window, a manager) gets a folder of its skills, made new from the role's
catalog at every start: `<private home of the area>/kodel-skills/<session>.<random>/.claude/skills/<agent name>/` for
a worker, `<manager home>/kodel-skills/manager.<random>/` for the node's manager (only the node's and kodel's skills of
the manager role). Under a sandbox (`docs/sandbox.md`) `<private home>/kodel-skills` is closed to the agent's writes,
as the read-only paths of a checkout are: kodel fills it while the session runs, so a link the agent swapped in there
could send kodel's writes and removals outside the sandbox, and a skill the agent wrote there would be offered to its
engine. Where the agent can write its home (no sandbox), every folder on the way is checked to be no link before kodel
writes or removes there, and the adapters keep the texts as kodel wrote them: what the agent writes there is not what
a call of a skill sends. Each
engine gets it its way:

| | the folder | `/<name> words` |
| --- | --- | --- |
| claude | `--add-dir <folder>` | claude expands the skill itself |
| codex | `skills/extraRoots/set` | a turn of the input `{ type: "skill", name, path }` and the words |
| opencode | takes no folder from kodel | the message is the skill's text, then the words |

A skill a person changes while a session runs (a proposal accepted, a skill saved in the window, a committed version
accepted, in the window or the terminal) is written into the folder of every running session as well: kodel keeps
where each folder is under `<state base>/skills/live/` (a record is dropped when its folder is gone or a week old),
and writes the role's catalog there again, every folder on the way checked once more. Claude watches the folder and
offers the skill in the same conversation; the window's `/` menu reads the list again. The record also names, by the
agent's name of each skill, the hash and description of what kodel wrote; the state base is closed to the agent, so the
record is what kodel wrote whatever the agent did to its folder. Before each turn the adapter of codex and opencode
reads the record: a skill whose files in the folder have the hash it names is taken (a `/<name>` call sends it from
then on), one whose files do not is not, and the session keeps what it had of it. What was taken, changed or removed
is told to the agent in a note before the person's words (`[kodel] The person changed the skills of this session while
it runs: ...`, with the path of each new skill's `SKILL.md`), so it can use a new skill though its engine read its list
of skills at the start. Refills run one at a time in a process, and a skill's folder is written beside itself under a
hidden name and renamed in place, so no listing takes a write that goes on. A message sent while a turn runs (steer)
goes as it is: a `/<name>` there is not expanded, and the note waits for the next turn.

A turn that begins with `/<name>` of one of the session's skills calls it. The window's field opens a menu at `/`
(`GET /v1/projects/{id}/skills?role=worker`, `GET /v1/managers/skills`): the skills come in groups by source (project,
node, plugins, kodel), a word after `/` finds them by any part of the name or by their description, and with nothing typed
a group shows its first eight with a row for the rest. The list shows the names; the picked skill (by the arrows or
the pointer) is shown in full beside it, under it where the field is narrow: its description, source and roles. A button of the window that starts kodel's
own skill (Design a pipeline) starts a session with `/kodel-design …`.

## Writing a skill

A person writes a skill of the project or of the node in the window (Settings › Skills, New skill), or changes one
there (Edit); the form opens in a panel beside the list. It edits the frontmatter's `description`, `roles` and
`explicit` and the text of `SKILL.md`; the other keys of the frontmatter and the other files of the folder are kept as they are, and the name and the place of a
skill do not change. The words are the person's, so nothing waits for an acceptance: the skill is written where its
source keeps it, the same rules checked as for a folder (a text that looks like a secret is refused). Kept in the
repository it is written into the main checkout and given once committed, like an accepted proposal. A save names the
version the form was opened with and is refused once another one is there; a new skill never replaces one of its
name. A run already going keeps the version it pinned. The routes are `GET /v1/projects/{id}/skills/edit` and
`POST /v1/projects/{id}/skills/save`; kodel's own skills and a plugin's are not changed there.

## Proposals

An agent never writes a skill. The node's manager proposes one with `skill_propose_change`: a new skill or a change of
one, for a project or for the node, with its description, roles, instructions, files and why. It reads the skills as
they are now with `skill_read` (the list of a source without `name`, every file of one with it), so a change starts
from the text there is. A change keeps what it does not name: the other files of the skill and the other keys of its
frontmatter. The proposal waits in
`<state base>/skills/proposals/<id>.json` (its id is `skp_…`) and no agent is given it. A person accepts or drops it:

- in the manager's conversation: the proposal is shown there as a short card (`show_skill_proposal` shows it again while
  it waits) with the skill's name, where it goes, who is given it and its description. Review opens it in a panel beside
  the conversation: the agent's reason, the text of a new skill, or for a change the difference of each file from the
  skill as it is now, and Accept or Discard. The card then says what became of it;
- in the window: Settings › Proposals, and the Skills section of the project's settings;
- in a terminal: `kodel skill proposals show [id]`, `kodel skill proposals apply <id>`,
  `kodel skill proposals discard <id>` (the last two are a person's).

Kodel puts in a proposal the version of the skill there is now; accepting refuses when the skill changed since, or when
a proposal of a new skill names one that exists. Accepting writes the skill where its source keeps it, every folder on
the way checked to be no link. A project that keeps its skills in the repository gets the files in its checkout;
agents are given the skill once it is committed. A session that sees only some projects proposes no skill of the node.

## Plugins

A plugin lists its skills in its manifest (`docs/plugins.md`): `skills: [{ name, path, roles, explicit }]`. A plugin of
skills alone has no `entry` and runs nothing. A skill whose text names a tool of its plugin writes `{{tool:<name>}}`,
and kodel puts the name of that tool for the agent's engine. The trust summary of a plugin names its skills; the
person's trust of the plugin's code covers their text.

## Commands

- `kodel skill ls [--role worker|manager] [--json]`: the catalog, the names that lost to another source, the folders
  left out.
- `kodel skill show <ref> [--file <path>]`: a skill as it is now.
- `kodel skill accept <ref>`: a person accepts the committed version of a project's skill kept in the repository.
- `kodel skill proposals show|apply|discard`: above.

## Errors

| code | when |
| --- | --- |
| `SKILL_UNAVAILABLE` | a pipeline names a skill no source has; a pinned version is not kept on this machine |
| `INVALID_ARGUMENTS` | `pipeline_skill_read` of a skill the run does not give now, a bad file; a proposal that breaks a rule |
