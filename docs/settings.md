# Settings of the node and its projects

The settings a person changes in the window, and a manager may propose, are one module (TASK-9W9E): a **catalog** of
every setting that is one value, a **service** that reads them and applies a change, and the **proposals** a manager
makes, which the person accepts, edits or discards in a card. There is one way a setting is written; the settings
screens, the card of a proposal and the node's API all go through it.

## The catalog

`@kodel-ai/pipeline-core/settings` (`catalog.ts`) names each setting by an id (`node.sandbox.mode`,
`project.worktree.mode`, `node.voice.providers.{provider}.model`) with:

- where it is kept (`store`): the config of a project of the node (`<base>/projects/<id>/config.yaml`), the project's
  settings on the machine (`settings.yaml` beside it), the node's registry (`projects.yaml`), the node's voice, its MCP
  access, the secrets of a project or of the node, the task sources of a project, a voice provider's key, or this device (the window's own, never the node's);
- the section of the settings window it is shown in, its words (label, help, what changing it opens), its control
  (a switch, a choice, a number, a line, a field for a credential, a button to a screen), its default, and when it
  takes effect (now, the next run, the next agent);
- the schema of its value, and what it requires (`node.sandbox.mode: docker` needs `node.sandbox.docker.image`); with
  `only`, the window shows what it requires only while it has that value (`node.forwards.ports` under `ports`);
- for a choice, what a value does not do (`caveat`), shown with the control, in the section and on a proposal's card,
  for as long as that value is the one chosen (`node.forwards.remote: path`, a preview with no browser storage).

A task source is a few lines (`project.tasks.sources.{source}.tracker`, `.create`, `.transition`, `.autostart`):
the tracker is kodel's own (`local`) or one bundled with kodel (`github`), added and taken away as the Task sources
screen does it; its policies are kept by the node with who changed them (the device that accepted). A new source
allows nothing its lines do not say, the bundled tracker is refused where a source of its kind is already there (a copy
the person added from git), and a tracker from git or a folder is taken away only on the screen, which drops its trust.
`project.tasks.default_create` is kept by the same store, so one change adds a source and sends new tasks there. Such a
change is undone from what was there before it, not written back the other way. What only the
person does on a screen is a line with a button to it (`kind: "plate"`): the node's GitHub sign-in
(`node.github.account`, with a live hint whether it is signed in), a tracker from git or a folder and its trust
(`project.plugins.add`), a connector's grant (`project.connectors.grant`), another repository
(`project.repositories.add`) and an MCP token (`node.mcp.token`).

The answers about usage data (`node.telemetry.runs`, `app.telemetry.activity`; `docs/telemetry.md`) are the person's
consent: a manager may propose them only in a proposal of their own, its card says what the person agrees to, and an
accept is their answer, kept with who gave it. The desktop app with its own node has one answer for both.

Left out, on purpose: the pause of a queue (an action with who and when), `storage` and `project_id` (they move the
history), and the structured blocks `engines`, `serve.start`, `mcp` and `commands`, which stay the file's.

A project whose config is in its own repository (not a project of the node) has no settings here:
`SETTINGS_NOT_ON_NODE`.

## Reading

`GET /v1/settings?scope=node|project&project=<id>&section=<section>` answers each setting with its value now and where
it comes from: `file` (set), `default`, or `flag` (MCP access, from the `--mcp` the node was started with). A credential
is never a value: it says only whether one is stored. A manager reads the same with `settings_get`, and the docs of the
settings, a topic at a time with the table of its settings made from the catalog, with `settings_docs`.

## Changing

`POST /v1/settings` takes `{scope, project?, values: [{setting, from, to}], credentials?: [{setting, action, value?}],
follow?}`. Each value is changed **from what the window showed** (`from`): a key someone changed since is a conflict,
`409 settings_changed` with `changed: [{setting, from, now}]`; a change of another key of the same file (a pause, a
grant) is not. `to: null` empties an optional setting (back to its default).

A change is applied whole or not at all:

1. every value is checked against the catalog and what it requires, and every store parses the change whole (a rule
   across keys) before anything is written; a value that looks like a credential is refused (`settings_invalid`): a
   credential goes in a secret;
2. the stores are written one by one, each under its own lock (`settings.yaml` under the lock every writer of it takes,
   `projects.yaml` under the registry's, the others under a file lock);
3. when a store fails, the ones already written are set back, key by key; a credential, which cannot be read back, is
   written last (a voice provider's key goes with its provider's values, in the voice's own save);
4. a line is appended to `<base>/settings/history.jsonl`. The history is only written for now; nothing shows it.

A process that dies in the middle leaves `<base>/settings/pending.json`, and `GET /v1/settings` answers `interrupted`
with the settings that may be half changed; the window says so above the form.

Comments of `config.yaml` are kept; `projects.yaml` and `settings.yaml` are written whole, as before.

A change through the node takes effect at once, a right of an agent too: the config of a project of the node lives
under the state base, which the sandbox of the agents does not open, so it is read as it is, at every call
(`docs/decisions.md`). Every setting that widens what an agent may do says so in the card and on the screen.

## Proposals

A manager proposes with `settings_propose_change` (`docs/mcp-roles.md`): a title, why, and lines: `{setting, to}` for
a value, `{setting, stored: "set" | "remove"}` for a credential, `{setting, plate: true}` for a button to a screen (an
MCP token is made by the person on the screen of MCP access). The tool takes no credential's value. The node keeps the
proposal in `<base>/settings/proposals/<id>.json` (20 waiting at most; decided ones a week, 50 at most) and shows it as
a card in the manager's conversation (`show_settings_proposal`); a proposal of the same conversation over the same
settings replaces the one before. It waits in the inbox (`settings_proposal`) and in Settings › Proposals of the node.

The card is built by the node from the catalog and its reads, never from what the agent sent: lines grouped by what
they belong to (Project, Node, This app) and by section, each group with a link to its section; a line the catalog does
not know is not shown and never applied. The person changes a value (the line is marked, with what was proposed), leaves
a line out, types a credential in a field the agent never sees, and accepts or discards it:

- `POST /v1/settings/proposals/<id>/accept` takes `{overrides?, dropped?, credentials?, seen?, via?}`: the values the
  person chose instead, the lines left out, the credentials typed (three at most), what each value was when the card
  showed it, and the card it came from. It applies the rest as `POST /v1/settings` does and records the decision.
- `POST /v1/settings/proposals/<id>/discard` takes `{via?}`.

A manager's server writes its proposals from its own process, so the node reads the waiting ones at each tick of its
event stream and says `event: settings` (`{waiting: [ids]}`) when they changed: a card replaced or decided elsewhere
reads itself again and stops offering its buttons. A later proposal of the same conversation over the same settings
replaces the one before, also when the conversation goes on in a new session after the node restarted (`by.conversation`,
the first session of its chain).

From a card, the manager gets a note (`Kodel: from your card, the person applied …`): the settings by id, whether the
person changed or left out each, and a value only of a switch, a choice or a number. Text the person typed and every
credential stay out of it; the manager reads them with `settings_get`.

No agent applies a setting: there is no tool for it, and no key of `decisions.agent` lets one.
