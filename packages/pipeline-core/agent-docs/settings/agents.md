# Agents and their limits

The node starts at most `node.agents.max` background agents at once. In a project, `project.agents.max` bounds its
agents at work (one agent of a run when not set), `project.agents.max_open` the runs open at once, at work and waiting
for the person together (no task starts while that many are open), and `project.agents.max_parallel` the parallel
steps of one fork. `node.autostart` says whether the node starts ready tasks on its own.

<!-- reference -->
