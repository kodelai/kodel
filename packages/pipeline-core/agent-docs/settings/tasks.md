# Tasks

Where a project's tasks are kept, where they come from and how they move when a run starts.

## Task sources

A project's tasks come from its task sources. `local` is kodel's own tracker and is always there. Another source is
a tracker the node reads, named by the source (`github`, `tracker`, ...). `settings_get` with the topic `tasks` lists
the sources the project has: each one has the lines `project.tasks.sources.{source}.tracker`, `.create`,
`.transition` and `.autostart`.

To connect a tracker, propose its lines in one proposal:

- `project.tasks.sources.github.tracker: github` adds the GitHub issues of the project's repository. The GitHub
  tracker is bundled with kodel: there is nothing to develop or install, and it reads the issues with the node's
  GitHub sign-in. Add the line `node.github.account` (`{ setting, plate: true }`) to the proposal: the card says
  whether the node is signed in and has a button to the screen where the person signs it in. Never ask for a token.
- `.create`, `.transition`: who may create and move its tasks (`off`, `person`, `agent`). A new source allows
  nobody until the person says so; `agent` widens what an agent may do, propose it only when the person asks.
- `.autostart`: `off`, or `all` to have the node start an agent on each of its ready tasks. A condition by labels is
  set by the person in Task sources.
- `project.tasks.default_create` names the source a new task goes to, when the person wants new tasks there.

A tracker that is not bundled with kodel (from git or a folder) is added and trusted by the person: propose the line
`project.plugins.add` (a button to Task sources). Propose developing a tracker plugin only when no source fits and
the person asks for one. Setting `.tracker` to nothing takes a source away; `local` stays.

<!-- reference -->
