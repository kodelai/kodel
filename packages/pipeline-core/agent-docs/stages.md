# Stages and owners

A team splits a pipeline between roles: the plan belongs to analysts, the development to developers, QA to
testers. A **stage** is such a part, a group of steps owned by a role; a step may also name its own owner.

The **owner of a step** is its own `owner`, else its stage's, else the pipeline's. Any one of its roles:

- decides the step's gate, answers the step's questions, and deals with its problems (a failed check, a pause, a
  stopped agent);
- approves a change of the step, of the edges into and out of it, and a change that opens a way around a gate.

The **owner of the pipeline** approves the structure: the list of stages, who owns what, the edges between stages
(the hand-offs and the ways back), and the pipeline's own fields. A run goes from one stage to the next by its edges,
as always: a hand-off is just an edge between two stages.

A role is a name the host knows (a project role on a server); the engine never interprets it. On a node of one
person every role is that person, so stages change nothing there but what the window shows.

Rules:

- With `stages`, every node names its `stage` (no stage is taken from the node above: moving a step must not change
  who owns it), and every stage has a node. Without `stages`, the whole pipeline is one stage, `main`.
- A stage's `id` is like a slug and lives apart from the slugs of the nodes; `main` is reserved.
- `owner` is one role or a list of roles of which any one will do: lowercase letters, digits, `.`, `-` and `_`.
- The branches of a fork may lie in different stages.
- Give a step its own `owner` only when someone else decides it inside a stage (a lead's review gate inside the
  developers' stage). Do not invent roles: ask the person which roles the team has, or leave owners out.

```yaml
name: feature
owner: lead
stages:
  - { id: plan, name: Plan, owner: analyst }
  - { id: dev, name: Development, owner: developer }
nodes:
  - { slug: plan, stage: plan, kind: agent, prompt: "Plan {{task}}" }
  - { slug: plan-approval, stage: plan, kind: human, prompt: "Approve the plan?" }
  - { slug: impl, stage: dev, kind: agent, prompt: "Implement the plan" }
  - { slug: code-review, stage: dev, owner: lead, kind: human, prompt: "Approve the change?" }
edges:
  - { from: plan, to: plan-approval }
  - { from: plan-approval, to: impl, when: approved }
  - { from: plan-approval, to: plan, when: rejected }
  - { from: impl, to: code-review }
  - { from: code-review, to: impl, when: rejected }
```

<!-- reference -->
