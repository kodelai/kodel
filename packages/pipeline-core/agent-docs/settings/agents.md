# Agents and their limits

The node starts at most `node.agents.max` background agents at once; a project may have a lower limit of its own
(`project.agents.max`), a task at most `project.agents.max_runs` runs at once, and a run at most
`project.agents.max_parallel` parallel steps. `node.autostart` says whether the node starts ready tasks on its own.

<!-- reference -->
