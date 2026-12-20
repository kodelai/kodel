# Isolation of runs

How far apart the runs of a task work comes from three settings together:

- **Own worktree for each run** (`project.worktree.mode`): on (`auto`, the default), each run works in a git
  worktree of its own, never in the person's checkout. Off: runs change the checkout's files directly.
- **Sandbox** (`node.sandbox.mode`, a setting of the node for every project): what an agent may touch on the
  machine. `none` is anything the person can; `disk` (the default) is the run's workspace and what the person
  adds; `docker` runs the agent in a container and needs `node.sandbox.docker.image`.
- **Folder of workspaces** (`node.agents.workspaces_dir`) and the branch a workspace starts from
  (`project.repositories.{repository}.default_branch`).

When the person asks whether tasks run in isolation, read these with `settings_get` (`topic: "isolation"`) and say
what each one is now.

<!-- reference -->
