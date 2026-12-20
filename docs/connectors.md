# Connectors

A **connector** is an outside MCP server (an HTTP one, a local command, or the tools of a trusted plugin) whose
tools the agent of a run, or the node's manager, may call (TASK-YX58). This page says what works in this build and
what the rest of the design is; the parts not built yet are marked **later**.

## The rule in one line

A pipeline **asks** for connectors; the person **grants** them. What a step may call is its request, within what the
person granted the project, within the tools the person approved in the node's catalog. A pipeline lives in the
repository and an agent can propose one, so a pipeline never grants anything.

## In a pipeline

A pipeline and its agent steps name the tools an agent is given in one field, `tools`, whether a tool comes from a
plugin or from an MCP connector (plugin API 2; it replaces the `mcp` block):

```yaml
version: 1
name: feature
tools: ["wiki.*"]                     # every agent step is given these, before its own

nodes:
  - slug: plan                        # wiki.*
    kind: agent
    prompt: …
  - slug: impl                        # wiki.* but delete_*, github's get_*, playwright if available
    kind: agent
    prompt: …
    tools:
      - "mcp.github.get_*"
      - { use: "mcp.playwright.*", optional: true }
      - "!wiki.delete_*"
  - slug: review                      # only its own
    kind: agent
    prompt: …
    tools: ["!*", "mcp.github.create_pull_request_review", "analyzer.findings"]
  - slug: publish
    kind: agent
    prompt: …
    push: true                        # a plugin may push the run's branch from this step, nowhere else
```

| Entry | Means |
| --- | --- |
| `weather.forecast` | the tool `forecast` of the plugin `weather` |
| `weather.*` | every tool of the plugin, its `explicit` ones included |
| `mcp.github.get_*` | the tools of the MCP connector `github` the mask matches |
| `*` | every granted tool that is not `explicit` |
| `!wiki.delete_*` | takes out what the entries before it gave (the pipeline's included) |
| `"!*"` | first on a step: the step starts from nothing, not from the pipeline's list |
| `{ use: "mcp.playwright.*", optional: true }` | the step goes on without that plugin or connector |

- A reference is `<plugin>.<tool>` or `mcp.<connector>.<tool>`; the id is a plugin's or a connector's id (lowercase
  letters, digits and dashes, 2 to 31 long, starting with a letter). Only the tool's part is a mask: `*` stands for
  any run of characters; nothing else is special, and case matters. A plugin's reference never reaches an MCP
  connector of the same id, nor the other way round.
- Entries apply in order: a reference adds what it matches, a `!` takes out what it matches of what came before.
  A step's list is the pipeline's followed by its own, unless it starts with `"!*"`.
- kodel's own tools (`pipeline_*`) are always there: name none of them (`kodel.…` and `mcp.kodel.…` are refused).
- **Required or optional.** A plugin or connector a reference names, not `optional`, is required: when it is not
  available a new run does not start (below). What `*` or the implicit grant reaches is never required.
- **Where tools are given implicitly** is a closed list, and nothing else is ever given a tool it was not named:
  1. a session with no pipeline, in a project the plugin or connector is granted to;
  2. the manager (of a project, or of the node: its own grant);
  3. an agent step of a pipeline that names no `tools` (neither the step nor the pipeline).

  There an agent is given every granted tool **except** the ones a plugin's manifest marks `"explicit": true`; such a
  tool is given only where a pipeline names its plugin, by the exact name (`analyzer.findings`) or by a mask
  (`analyzer.*`). A new role of an agent gets the tools of plugins and connectors only by name.
- Only an agent step takes `tools`. On a `command` or `human` step it is refused, and so is a step with `engine`
  (it gets none yet). The pipeline's list applies to agent steps only.
- `push: true` (any step) is the author's leave for a plugin to push the run's branch from that step; the plugin's
  own `permissions.push` is needed too (`docs/plugins.md`). Without it no plugin pushes there.
- Refused with the reason (`PIPELINE_INVALID`): an entry that is not a reference, one listed twice, `"!*"` that is
  not first or is on the pipeline's list, a `!` with nothing added before it, `optional` on a `!` or on `*`.
- **The `mcp` block is gone**: a pipeline with `mcp` is refused, and the error spells the `tools` that ask for the
  same (`mcp: { servers: [{ name: github, tools: [get_*] }] }` reads as `tools: ["mcp.github.get_*"]`). A run whose
  pinned pipeline has the block cannot be read by this kodel: clear it (`AGENTS.md`, no compatibility before the
  first release).
- A name the catalog does not have is not an error of the pipeline: each node has its own catalog, and a pipeline is
  shared. It is a status of the step (below).

## The node's catalog

Not to be confused with the plugin catalog of `docs/plugins.md`, the list of plugins Kodel installs. The connectors
a node knows are the person's file `<state base>/connectors/catalog.yaml`. A person changes it with
`kodel connector add|rm` in a terminal on the node, or from the window (below); an agent never writes it.

```yaml
version: 1
connectors:
  github:
    title: GitHub
    transport:
      kind: http                       # Streamable HTTP, or SSE for an older server
      url: https://api.githubcopilot.com/mcp/
      headers: { Authorization: "Bearer ${secret:GITHUB_TOKEN}" }
    timeout_s: 60                      # one call; 60 without it
    tools: { allow: ["get_*", "list_*", "create_pull_request"] }   # served at most
  playwright:
    transport:
      kind: stdio                      # a program this node starts; no shell
      command: [npx, -y, "@playwright/mcp@0.0.41"]
      env: { }                         # the only variables it gets, besides PATH, HOME, LANG and TMPDIR
    log: args_off                      # keep the names and times of its calls, not their arguments
```

- An id is lowercase letters, digits and dashes, 2 to 31 long, starting with a letter; `kodel` is kodel's own server.
- A secret is named, `${secret:NAME}`, in a header or a variable, never in a url or a command. Its value is looked up
  in the project's secrets, then the node's (`kodel secret set NAME --node`, `<state base>/secrets/node.json`, never
  given to agents); never in the node's environment. It is put in when the connector is reached, by kodel, outside
  the agent; an agent never sees it, and every value is redacted from what the node writes.
- A stdio connector starts **in the node's sandbox** (`docs/sandbox.md`), the mode the person set in `executor.sandbox`
  of the registry (`disk` by default): its folder (`cwd`, else `kodel-connectors-<node>/<id>` in the system's temporary
  folder, outside the state base) is its area, which it may write; it gets a private home; the state base (the
  catalog, the approvals, every secret) and the person's home are closed to it, as to an agent. It gets the
  variables its entry names, `PATH`, `LANG` and the sandbox's `HOME` and `TMPDIR` (and `LOGNAME`, `SHELL`, `TERM`, `USER`,
  which the MCP SDK adds). A sandbox that does not work on the machine refuses the connector with the reason, never
  starts it without one; `mode: none` runs it as the node's user. Its program must be readable from the sandbox: a
  program on `PATH`, or a script in its folder.

## Your own tools: a plugin

A plugin's tools come to a project in one of two ways:

- **A plugin installed on the node** (`docs/plugins.md`, "One plugin, one record", and the plugins of the plugin
  catalog, "The plugin catalog"): its one record serves its tools as a connector named after the plugin. It is not in
  `catalog.yaml` and has nothing to approve here: the person trusted it once, when installing it. Connectors lists it
  as the plugin's row with **Plugin**, which opens its panel; a project's **Grant** and **Revoke** of that row turn its
  Tools part on and off, and `kodel connector approve` of it refuses and names `kodel plugin trust`. Its Tools part is not
  turned on while a connector of `catalog.yaml` holds the same name.
  A connector of a plugin that an older kodel kept in the catalog and that the move into records left there (a
  second connector of the same plugin, or one whose approval did not hold) stays a connector of the catalog,
  approved as below.
- **A connector of the catalog** (`kodel connector add <id> --plugin …`), below: the way of a plugin developed on the
  node (`plugin:<id>@v<N>`) and of a folder the person points at.

A connector may be a **plugin** of yours (`docs/plugins.md`) whose `tools` surface is its tools: a folder with a
manifest that declares each tool and its input, and the code that handles them. Nothing is installed and no MCP
server is written:

```json
{
  "id": "mytools",
  "version": "0.1.0",
  "api": 1,
  "entry": "plugin.mjs",
  "env": ["MYTOOLS_TOKEN"],
  "tools": [
    {
      "name": "add",
      "description": "Add two numbers.",
      "read_only": true,
      "input": {
        "type": "object",
        "properties": { "a": { "type": "number" }, "b": { "type": "number" } },
        "required": ["a", "b"]
      }
    }
  ]
}
```

```js
// plugin.mjs
export default {
  setup(host) {
    host.tools.handle("add", async ({ a, b }) => ({ sum: a + b }));
  },
};
```

- `tools`: at most 32, each with a `name` (lowercase letters, digits and `_`), a `description`, its `input` (an object
  schema of the subset of `options`), and optionally `read_only` and `timeout_s` (60 by default, at most 600).
- A handler gets the agent's arguments and returns JSON (given to the agent as text) or MCP's `{ content: [...] }`; an
  error it throws is the tool's error, its message shown to the agent. A declared tool with no handler, or a handler
  of a tool not declared, stops the plugin.
- `kodel plugin new <id> --tools --api 1 [--dir <folder>]` writes one to start from (a tool `hello`, its handler, a
  README) into `.kodel/plugins/<id>` of the project (shared with the team through git) or the folder given; it runs and
  trusts nothing, so an agent may write one when asked. Without `--api 1` it writes a plugin of api 2
  (`docs/plugins.md`, "Plugin api 2: the author's tools"), which the node runs once its api 2 runtime is there.
- `kodel plugin test <folder> --tool <name> --args '<json>' [--option name=value]… [--env-file <file>]` calls one tool
  of the folder as it is, untrusted: its arguments are checked against its input, it runs in a plugin process under
  Node's `--permission` with only the variables given (this environment or the file: test values, never the node's
  secrets), and nothing is approved or recorded. An agent iterates with it; the person turns the plugin on at the end.
- **In the window**, the node's settings → Connectors → **Write a tool** opens the Plugins window, where an agent
  writes the plugin with the person in a folder of the node and the person accepts its versions; the card of an
  accepted version of a plugin of tools offers **Add to connectors** (`--plugin plugin:<id>@v<N>`), and moving the
  connector to another version, a later one or an earlier one (`docs/plugins.md`, "Developing a plugin on the node").
- `kodel connector add <id> --plugin <folder> [--option name=value]…`: the connector's id is the plugin's. Its tools
  are listed from the manifest, without running anything; `approve` pins **the code and the manifest** with the
  rest, and copies the code to `<state base>/verified/`: that copy is what runs. A changed file makes the connector
  not approved until the person approves it again.
- It runs in a plugin process under Node's `--permission`: it reads its verified copy and writes its own folder
  `<state base>/plugins/storage/<id>/`, with only the variables its manifest's `env` names, from the project's or the
  node's secrets by those names. The network is open to it, as to a plugin.

### Tools that change: `dynamic_tools`

A plugin of api 2 may build its tools at run time from its settings (a tool for each method of an OpenAPI description
the person names): `"dynamic_tools": true` in its manifest (or `{}`), and in its code one `host.tools.dynamic(fn)`.
`fn(ctx)` gets the project's context (`options`, `project`, `signal`; no `run`) and returns a list of tools, each with
its `name`, `description`, `input`, optionally `read_only` and `timeout_s`, and its `call(args, ctx)`.
`host.tools.changed()` asks kodel to read the list again. The tools of the manifest live beside the list as usual.

- **When the list is read**: when the plugin's process starts (a call that finds a process other than the one that gave
  the list asks it first: the process restarted, or its options or secrets changed and a new one started), when the
  plugin calls `host.tools.changed()` (at most once in 5 s, of the process that runs now: it never starts a process or
  keeps one from idling out), and when kodel's server starts for a session.
- **What kodel takes of it** is checked as a manifest's tool: a name is brought to the rules (`getUserById` →
  `get_user_by_id`, `users.list` → `users_list`); a tool whose name then collides with another or with a tool of the
  manifest, runs past `<id>__<name>` of 48 characters, has no description (at most 1,000 characters), no `call`, an
  input that is not an object schema or is over 16,000 characters, a control, direction or zero-width character in its
  description or anywhere in its input, or comes past the 128th, is not served. A
  list that cannot be read (the plugin threw, timed out, answered something else) serves none of its tools; the tools
  of the manifest stay.
- **No approval one by one.** The person agreed to the set changing when they trusted the plugin; a dynamic tool is
  never `explicit`. The person's narrowing applies as to the other tools: the entry's `tools.allow`, the project's
  grant (`--tools` masks), a pipeline's `tools` (`acme-api.get_*`, `!acme-api.purge_cache`), and every call is checked
  against the steps being worked. The arguments of a call are checked against the tool's `input` before the plugin
  gets them, and the call goes to the `call` of the last list the process gave.
- **The agents see the change.** kodel's server declares `tools.listChanged` and, when a plugin's list changes, adds
  and removes the tools and sends `notifications/tools/list_changed`. What an engine does with it (spike of
  2026-12-16: claude 2.1.345, codex 0.165 and 0.178, opencode 2.0.32):

  | Engine | New tools |
  | --- | --- |
  | Claude Code (terminal, `-p`, `worker: sdk`) | in the same session, at once |
  | opencode (terminal, `worker: sdk`) | in the same session, from its next tool call |
  | Codex (`exec`, `worker: sdk`) | from its next session (a new process, `thread/resume`) |

  A tool that is gone is refused at the next call (`CONNECTOR_NOT_IN_STEP`, or the plugin's `PLUGIN_INVALID`: no
  longer listed). The server's instructions name the plugins whose tools change.
- **claude needs the whole server allowed.** A tool claude learns of later is shown to it but refused at the call
  unless its allow list has a rule for the whole server, `mcp__kodel`, not a list of names. kodel gives its background
  agents that rule when a plugin of dynamic tools is granted to the project (the deny list still refuses the decision
  tools); opencode gets `kodel_<plugin>__*`. For your own Claude Code with `.mcp.json`, allow `mcp__kodel` in your own
  settings; kodel never writes `.mcp.json` or `.claude/settings*.json`.
- Not yet: the plugin screen and `kodel plugin doctor` showing the current list, what changed and the tools refused,
  and a change of settings telling a live session before its next call (the list is read again then).

## The person's approval

A connector in the catalog serves nothing until the person approves it: `kodel connector approve <id>` shows how it is
reached, starts it (a stdio one only after a yes) and lists its tools, and on a second yes records what was shown in
`<state base>/trust/connectors/<id>.json`:

- the transport as it stands: another url, header template, command or variable makes it **not approved** again;
- each tool with its description and input schema. A tool whose definition the server gives otherwise later is not
  served until the person approves it again (a "rug pull"); a new tool is not served either. `kodel connector doctor`
  says which.

`tools.allow`, `timeout_s` and `log` are the person's narrowing, not part of what is approved: changing them needs no
new approval. A tool whose served name (`mcp_<id>__<tool>`, a plugin's `<id>__<tool>`) would be longer than 52
characters, or has characters an engine does not take, is never served (`approve` says so). The limit counts no
engine's prefix (52 keeps claude's `mcp__kodel__` within its 64).

## A project's grant

A project's agents may call a connector only when the person granted it to the project, in the project's settings on
the node (`<state base>/projects/<id>/settings.yaml`, `kodel connector grant <id> [--tools <mask>…]`):

```yaml
connectors:
  github: { tools: ["get_*", "list_*"] }   # these approved tools only
  playwright: {}                           # every approved tool
```

**The node's manager** has a grant of its own, in the `manager:` block of the registry (`projects.yaml` in the state
base, the person's; `kodel connector grant <id> --manager [--tools <mask>…]`, `revoke <id> --manager`, or the
connector's **The node's manager** switch in the window):

```yaml
manager:
  connectors:
    github: { tools: ["get_*", "list_*"] }
```

A manager session's server serves those connectors' tools (`mcp_<connector>__<tool>`, a plugin's `<plugin>__<tool>`,
never the `explicit` ones: the implicit grant), beside the manager tools and without `project`: a manager has no step, so each call is checked against that grant, the approval and the secrets
as they stand. It reads the node's secrets only (never a project's). Its calls are recorded in
`<state base>/connectors/calls/manager/sessions.jsonl`, with the session. claude's allow list of a manager names
them; a name its server would not serve refuses the start.

## Commands

| Command | Who | What |
| --- | --- | --- |
| `kodel connector ls [--json]` | anyone | the catalog and each connector's state for this project |
| `kodel connector tools <id>` | anyone | the tools this project's agents may call |
| `kodel connector doctor [id]` | anyone | reaches each approved connector and compares its tools with the approval |
| `kodel connector add <id> --url <url> [--header 'Name: value']…` | person | an HTTP connector |
| `kodel connector add <id> [--env NAME=value]… -- <command…>` | person | a stdio connector |
| `kodel connector approve <id>` / `unapprove <id>` | person | approve what is shown / withdraw it |
| `kodel connector grant <id> [--tools <mask>]…` / `revoke <id>` | person | this project's grant (`--manager`: the node's manager's) |
| `kodel connector rm <id>` | person | out of the catalog, with its approval |
| `kodel secret set <NAME> --node` | person | a secret of the node (`ls` and `rm` take `--node` too) |

In the window (the desktop app, the web UI):

- **The node's settings → Connectors**: the catalog. Add an HTTP server or a local program (secrets written as
  `${secret:NAME}`), set the node's secrets, **Review the tools** (a local program is started only after a yes: its
  tools are listed as the server gives them now, marked `new` or `changed` against the last approval, with any
  that an engine could not be given) and **Approve** them; **Withdraw approval**, **Remove**. While the catalog has no
  GitHub that comes with Kodel, a row offers to **Add** it (`kodel connector add github --plugin builtin:github`); only
  under the name `github`, which serves the step `github.pr`, so not while another connector holds that name.
- **A project's settings → Connectors**: each connector of the catalog with its state for the project; **Grant** it
  (every approved tool, or masks), change the masks, **Revoke**.
- **GitHub's panel** (**Plugin** on its connector, here or in a project's Connectors, or on its task source): *Where
  it works* in the project. **Tasks** turns its issues on as a task source (the add form of Task sources). **Tools and
  steps** turns on the pull request tools and the step `github.pr` in one action of the person: the connector is added
  if missing, what its code may do is shown, and on **Approve and turn on** it is approved as shown and granted to the
  project. **Turn off** takes only the project's grant.

The window's calls are the node's API (`docs/web.md`); like the person's commands they are open to every paired
device and audited, and an approval names the device:

| Call | What |
| --- | --- |
| `GET /v1/node/connectors` | the catalog: each entry, the secrets it reads and whether the node has them, its approval |
| `POST /v1/node/connectors` `{id, entry}` | add or change an entry (it serves nothing until approved as it stands) |
| `POST /v1/node/connectors` `{id, plugin, title?}` | add a plugin kodel ships by its name (`builtin:github`), as `kodel connector add <id> --plugin builtin:<name>`; nothing else is named this way |
| `DELETE /v1/node/connectors/{connector}` | remove it, with its approval |
| `POST /v1/node/connectors/{connector}/probe` `{project?}` | reach it and list its tools now, with the hashes the approval sends back |
| `POST /v1/node/connectors/{connector}/approve` `{config, tools_hash, project?}` | the node lists the tools again and records them only if they are what was shown (`409 connector_changed` otherwise) |
| `POST /v1/node/connectors/{connector}/unapprove` | withdraw the approval |
| `POST`, `DELETE /v1/node/connectors/{connector}/manager` `{tools?}` | the grant to the node's manager |
| `GET`, `POST /v1/node/secrets`, `DELETE /v1/node/secrets/{name}` | the node's secrets, never a value back |
| `GET /v1/projects/{id}/connectors` | the catalog as the project sees it, with its grants |
| `POST /v1/projects/{id}/connectors/{connector}/grant` `{tools?}`, `DELETE …/grant` | the project's grant |

A save of a project's other settings from the window keeps its grants.

`doctor` starts only connectors approved as they stand. The person's commands refuse without a terminal and inside
an agent's session (`AGENTS.md`).

## What a step gets

The access of each plugin or connector a step's `tools` reach is worked out from the facts its source gives
(`evaluateToolAccess`), one function for the start of a run, the listing of a session's tools, every call and "why
is it not there":

| Status | Meaning |
| --- | --- |
| `available` | it can be called; its tools are the approved ones, narrowed by the grant, narrowed by the masks |
| `not_configured` | no connector of that id in the node's catalog |
| `not_granted` | the project (or the manager) has no grant of it |
| `untrusted` | its command or code changed since the person trusted it, or was never trusted |
| `needs_secret` | a secret it names is not set |
| `needs_auth` | its sign-in is missing or expired |
| `unavailable` | configured and allowed, but it does not answer |
| `no_tools_match` | no approved and granted tool matches the references |

With the `local` source, `untrusted` is a connector not approved as it stands, `needs_secret` one whose
`${secret:…}` is set neither for the project nor for the node; `needs_auth` comes with sign-ins (**later**); a connector
that does not answer is `CONNECTOR_UNAVAILABLE` at the call. A required connector that is not `available` is `CONNECTOR_UNAVAILABLE`, with each one's status in `details`.

## How the agent reaches them

The engine never talks to a connector itself. **kodel's own MCP server serves the connectors' tools** to the agent of a
background run, beside the pipeline tools. Three forms of a name:

| Where | Form | Example |
| --- | --- | --- |
| a plugin's manifest, a connector's server | the tool | `get_issue` |
| a pipeline's `tools`, the plugin's screen | the reference | `mcp.github.get_issue`, `weather.forecast` |
| what kodel's server lists | the served name | `mcp_github__get_issue`, `weather__forecast` |

An engine adds its own prefix (in claude `mcp__kodel__mcp_github__get_issue`); never write that form in a prompt. That server runs in the session's holder, outside the agent's sandbox
(`docs/sandbox.md`), so it is there that the secret is put in, the call checked, recorded and redacted; the agent
sees neither the connector's address nor its credential.

- **Which tools.** The launcher tells the run's server its run (`kodel mcp --run <id>`). The server lists, for the
  life of the session, the union of what the run's agent steps are given (each step's `tools`), as far as they are
  approved and granted now; nothing is started to list them (the schemas are the approved ones). A session a person
  started by hand (no run) is given the implicit grant: every granted tool that is not `explicit`.
- **Each call is checked** against the steps an agent works now, read from the run's state at that call (`running`,
  or `rework` after a failed check): a step at a gate, a finished step or one not entered yet lends nothing. A tool
  outside them is refused with `CONNECTOR_NOT_IN_STEP`, which names the step and what it may call; with no step being
  worked, every call is refused. Fork workers of one session are checked against the union of the steps being worked.
  The grant, the approval and the secrets are read again too, so a change reaches the next call.
- **A changed tool** (its server describes it otherwise than at the approval) is not called; the connection is made
  at the first call and the tools are compared then.
- **Answers** are given as the server gives them, with the connector's secret values taken out (in the text and in
  JSON) and the redaction rules applied. A refusal or a failure is the tool's error, with kodel's code.
- **claude** gets each served name in its `--allowedTools` (the whole server, `mcp__kodel`, when a plugin of dynamic
  tools is granted: see "Tools that change"); codex and opencode take every tool of kodel's server.
- **The start of a run** is refused (`CONNECTOR_UNAVAILABLE`, with each connector's status in `details`) when a
  plugin or connector a step names (not `optional`) is not available; a run that goes on is not stopped. The node asks
  the same before: a start from the window or a manager is refused at its check (`why: connectors`, each connector and
  its status in `connectors`), before the person confirms, and the window links to Node → Connectors (a grant: the
  project's Connectors) instead of naming a command. `kodel daemon` asks it for the pipelines of the `serve.start`
  rules with the engines' check, at most once a minute: while one is missing it starts nothing, uses no attempt of a
  task, and the board says which connector needs what.
- Not yet: an agent the person runs themselves (Claude Code with `.mcp.json`) gets no connector from kodel;
  `pipeline_next_step` naming a step's connectors (**later**).

## The record of a call

Every call is recorded with the run, the step, the attempt, the session, the status (`ok`, `error`, `denied`,
`unavailable`), the code and the time, as a record of format 1 (`connectorCallSchema`), one line each in
`connector-calls/<run>.jsonl` (`sessions.jsonl` without a run) of the project's folder under the state base: never in
the repository, never where an agent's sandbox reaches. Its arguments are kept as
JSON text of at most 16 KB, after:

- every value under a key that names a credential (`token`, `secret`, `password`, `authorization`, `api_key`,
  `headers`, `env`, `cookie`, …) is replaced by `***`, six levels down;
- the literal values of the connector's secrets and the redaction rules of the project are applied.

Of the result only its size and an excerpt of at most 4 KB are kept, redacted the same way. A connector set to keep no
arguments keeps only the names, the status and the time.

## Sources

`ConnectorSource` (`packages/pipeline-core/src/connectors.ts`) is what a source of connectors implements: `list`,
`facts`, `tools`, `open` (a channel for calls) and an optional `propose`. Every call takes the scope, a project or the
node's manager, and answers only for what the person granted it. The node's own catalog is the `local` source
(`packages/local/src/connectors/`): `open` reaches the connector, lists its tools again and serves only those still as
approved, granted and allowed; Kodel Server's registry, with its grants, sign-ins and managed servers, is another (**later**).
