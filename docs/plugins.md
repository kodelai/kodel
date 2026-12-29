# Plugins

A plugin extends Kodel from outside the repository of Kodel: a **task tracker** your company runs, served as a task
source beside the local tracker, a code host, or **tools** an agent may call, served as a connector
(`docs/connectors.md`, "Your own tools: a plugin"). The design, with what comes later (notifications,
the UI), is [`docs/plans/plugin_design.md`](plans/plugin_design.md); this page is what works now (TASK-PC62).

One mechanism for every kind of extension: a plugin is a folder with a static manifest, `kodel-plugin.json`, and an
entry module. It runs in **its own Node process**, never inside Kodel, and **only after a person trusted it**.

## A tracker plugin as a task source

A project's task sources are your settings of the project, kept by the node (`docs/tasks.md`, "Where tasks are
kept"). A plugin is one more source, `kind: plugin:<id>`:

```yaml
# <state base>/projects/<project_id>/settings.yaml (or checkouts/<key>/settings.yaml): yours, never committed
version: 3
tasks:
  sources:
    - kind: local
      prefix: KDL
    - kind: plugin:acme-tracker
      from: git:git@git.example.com:tools/acme-tracker.git#4f2c9e1d0a6b…   # the full commit; or a folder on the node
      prefix: ENG                       # the part of its keys before the dash
      options:                          # checked against the plugin's manifest
        base_url: https://tracker.example.com/api/v1
        space: ENG
  default_create: local
```

- The local tracker stays on. A key goes to the source that owns its prefix; `task_list` shows both, each task with
  its `source`.
- A source that is not trusted, missing or broken does not take the others down: its keys answer why
  (`PLUGIN_UNTRUSTED` with the command, `PLUGIN_NOT_FOUND`, `PLUGIN_INVALID`), and everything else works.
- Who may create tasks in a source, who may move their status and which of its tasks the node starts on its own are
  its **policies** (below), kept by the node, not in this file. `create` and `transition` are checked before the
  plugin is called; `off` never reaches the tracker.
- Nothing of a particular tracker is in Kodel or in your project: its name is only in your settings.

## The GitHub plugin bundled with kodel

Kodel ships one plugin of its own, `github` (`plugins/github/` in this repository, `dist/plugins/github/` beside the
built `kodel.js`, its entry turned into JavaScript there: npm puts kodel under `node_modules`, where Node strips no
types). It is a plugin like any other (its own process, its manifest, the same contract), but its code is
trusted with kodel: a source `from: builtin:github` without options needs no trust record, and the trust summary says
`bundled with kodel <version>`. A source of it that gives options (`api_url`, `web_host`) says where it talks and where
the node's GitHub sign-in goes, so the person trusts that source like any other (`kodel plugin trust github`, or the
Review step of the window); its record pins the source, not kodel's code, and a change of its options turns it off until
it is trusted again. A GitHub Enterprise source added before this rule is untrusted until the person trusts it.

```yaml
    - kind: plugin:github
      from: builtin:github
      prefix: GH                        # GH-12 is the issue #12
```

Its policies (who creates tasks there, who moves them, which start on their own) are kept by the node: see
"Policies" below.

- **Tasks**: the issues of the project's own repository, as the node knows it (`host.project.repos`, below); there is
  no `repo` option. Statuses Open, In progress (the label `in progress`), Closed and Not planned; the other
  labels are the task's labels (`capabilities.labels`: a task is created and changed with them, the list filters by
  one, and the source's Autostart can wait for one); the runs of a task are comments marked `<!-- kodel:run … -->`.
  Such a mark counts only in a comment written by the node's own GitHub login: anyone can write the same text in a
  comment of their own, and it ties no run to the task. The list reads the newest 1000 issues of the repository (and
  says so when there are more).
- **Priority and type** (TASK-NXKZ): a task's priority is the value of the organization's issue field named
  Priority, its type the issue type; `task_schema` lists them, most important first, and the list is ordered by them
  like any tracker's. They are read only in kodel for now: a priority or a type given to `task_create` or
  `task_update` is refused (`TASK_UNSUPPORTED`); set them in GitHub. An owner that is a person, or a server without
  issue fields (GitHub Enterprise before 3.23), has none. With more than one source, `kodel daemon` ranks a priority by
  its place in its own source's list, not by its name.
- **Selection** (`capabilities.query`, `docs/tasks.md`, "Which tasks a source brings"): Assignee, Author, Label,
  Type and Milestone, the organization's issue fields (single and multiple choice filter and sort, numbers and dates
  only sort), and Created, Updated and Comments to sort by; `@me` is the node's GitHub login. The plugin narrows the
  listing with what GitHub filters itself (one assignee, author, milestone and type, labels all present) and checks
  every condition again on what it read; issue fields filter and sort in the plugin, since GitHub sorts by none. The first
  page of a list reads GitHub anew; the set read serves the pages after it for a minute. Priority and type are shown
  and filter and order a list, but kodel does not set them: `task_schema` names them in `read_only`. The count of the open
  issues comes from GitHub's search (30 calls a minute), kept five minutes; when the search refuses, the issues read
  are counted and the count says it is not exact. A task kodel creates in a source whose selection takes the issues
  assigned to `@me` is assigned to the node's login. Reading the issue types and fields needs the scope `read:org` of
  the node's sign-in (`docs/daemon.md`, "Connect GitHub"); without it the source has no issue fields.
- **Code host**: pull requests, their checks and merges (below) for every remote on `github.com`, with no source to
  add: when no trusted plugin of the project names the host of a remote, the bundled one serves `github.com`.
  A record of the plugin that says nothing of its Code (it was turned on for its tools or its tasks) changes nothing
  here; Code turned off, or the whole plugin turned off, does.
- It runs on Node 25 or later in the node's sandbox, like every plugin (an older Node refuses to start it and says
  which to install). Every request is `fetch(url, { auth: "github" })`: the node sets
  its GitHub sign-in, to GitHub's hosts only, and the plugin never holds the token. Options: `api_url` and `web_host`
  for a GitHub Enterprise server; `api_url` must be an `https` address (its host is in `permissions.network`), and a
  source with options needs the person's trust (above). The node's sign-in goes to an Enterprise host only once the
  node lists it among its GitHub hosts.
- Added as a task source like any plugin, with `builtin:github` for its place: `kodel plugin add builtin:github
  --prefix GH`, or the folder `builtin:github` in the window's add form.
- **The pull request of a run** (tools and the step `github.pr`): one switch per project in the window, **Pull
  requests** (*Where it works* on GitHub's panel, or its row in the project's settings, **Plugins**). It turns the
  plugin's Tools, Steps and Code on and off together, so it says On only when the step would start; there is nothing
  to approve, since the plugin comes with kodel. Its tools go only to the steps that name GitHub, so under the
  switch the panel names the pipelines that have such a step, or offers **Add a pull request step**: a draft of the
  pipeline with the step at its end. At a terminal: `kodel plugin enable github --parts
  tools,steps,code`. A connector `github` added by the older way (`kodel connector add github --plugin builtin:github`,
  approved and granted) goes into the same record, and its grant turns on the tools and the steps. Its id is kodel's
  own: only the folder kodel ships may take it. Then a pipeline names the step:

  ```yaml
  - slug: pr
    kind: github.pr
    push: true            # the step's tools push the run's branch
    settings: { base: main, wait_ci: true, max_fix_rounds: 3 }
  ```

  The agent of the step gets `github__pr_get`, `github__pr_open`, `github__pr_update`, `github__pr_push`,
  `github__pr_sync_base`, `github__ci_status`, `github__ci_logs` and `github__ci_rerun` (explicit tools: given to this
  step, not to every step).
  They work on the run's branch of its first working copy only: no merge, no close, no change of base, labels or
  reviewers. `pr_open` and `pr_push` push a clean working copy only; `ci_rerun` runs the failed checks of one commit
  twice at most. The step is closed by its checks, never by the agent's word: the engine's own `pr_current` (the pull
  request is open into the base and points at the run's `HEAD`) and, with `wait_ci`, the plugin's `github.ci` (CI is
  green on that commit, with `max_fix_rounds` rounds to fix it). Settings: `base`, `draft`, `wait_ci`,
  `max_fix_rounds`, `ci_require` (`required` or `all`), `no_ci` (`pass` or `fail`), `language` (of the pull request's
  text).

  `github.ci` (TASK-RDET) judges CI as the engine's `ci_green` does (the checks the branch requires, or all of them;
  a head with no check after 3 minutes is `no_ci`; green counts only when the same checks were there at the ask
  before), but it waits as "a check that waits" (below): while the checks run it answers `pending`, so the wait is in
  the run's journal (`check_progress`), the step's card says what it waits for ("1 of 2 checks done on `a1b2c3d`;
  running: test"), a restart of the run's host goes on from where it was, and the agent's round is not spent. It
  waits 45 minutes in all and sends only `GET` requests.

  A pull request that conflicts with its base gets no `pull_request` CI on GitHub, and GitHub says whether it merges
  only some time after a push. Both checks wait for that answer (60 s at most) and, when it does not merge, fail with
  the conflict, not with "no check ran"; the step's `onFail` puts it first and tells the agent there are no CI logs to
  read. The agent's sandbox has no GitHub sign-in, so it cannot fetch the base itself: `pr_sync_base` asks the node
  (`ctx.run.workspace.fetchBase`, the `push` permission), which fetches the base branch from the remote it knows, with its own
  sign-in, in a repository of its own that borrows the run's objects (never through the run's git config, which the
  agent can write), and copies only the fetched pack into the run's objects. No ref, file or setting of the working
  copy changes. The tool answers the base's tip, how far behind the branch is and the files a merge will conflict in
  (`git merge-tree`); the agent merges that commit (`git merge --signoff --no-edit <tip>`), resolves the conflicts,
  commits and pushes with `pr_push`.
- **In the step's card** (TASK-RDET): the step `github.pr` says where its pull request stands in its header ("PR #12"
  and a badge: draft, CI 3/7, CI failed with the checks, CI green, conflicts with its base, merged), from its facts
  `pr` (number, link, state, draft, base, head, whether it merges) and `ci` (the commit, pending, passed, failed or
  none, how many of the checks that count are done, the names of those that failed). Its tools and `github.ci` set
  them; a tool called on another step sets nothing there. Each tool has its row in the step's feed ("Opened PR #12
  into main", "Pushed a1b2c3d to PR #12", "CI on a1b2c3d: 3 passed, 1 failed, 0 running"); its texts link to
  `github.com`, or to the `web_host` of a GitHub Enterprise source (`permissions.links`).
- **Errors the person must fix** are errors of the step's environment: a tool or `github.ci` that finds the node's
  GitHub sign-in missing or refused says `ENV_AUTH_EXPIRED`, a used-up rate limit `ENV_RATE_LIMITED` (with when it
  lifts), and a refusal that is no rate limit (403) `ENV_NO_ACCESS` (with the repository's link). The tool pauses the run
  for the person and the agent ends its turn; the check waits for the person, or for the rate limit to lift within
  the hour, and the agent's attempt is not spent. The tracker and the code host keep their own codes (`TASK_*`,
  `CODE_*`).
- **In the run's card**: the plugin's section `pr` (`run_sections`, `builtin: pull_request`) shows the
  pull requests its tools opened in the run, each with its state (draft, open, merged, closed), its review and its CI
  (passing, running, failing with the failing checks), and links to GitHub. The node reads them from the run's journal
  (each tool's answer is kept with its call, `plugin_call.result`) and asks the code host for their state now, kept
  half a minute (`GET /v1/projects/{id}/runs/{run}/views`). A pull request the host cannot be asked about is shown as the
  run last saw it, and says so.
- **The `pr` step's card** has the plugin's page (`step_cards`, `ui/pr.html`): the pull request and its CI, check by
  check, with a check's log on a click. A page is drawn each time the step opens, so the `views` process keeps what it
  read for the pages that come (`max_age_s` of `pr_get`, `ci_status` and `ci_logs`, which an agent's call ignores): a
  finished run's page takes CI read within the hour and its pull request within 5 minutes, a running one's within a
  minute, and a page that saw its step change reads again. The same read is never made twice in 10 s, and CI that
  still runs is kept no longer than that.

## The code host surface

A plugin may serve a **code host** beside a tracker, or alone: `"code": { "hosts": ["github.com"] }` in its manifest
names the hosts of the remotes it serves, and `host.code.provide(impl)` registers the methods of the contract
`CodeHost` (`packages/pipeline-core/src/code.ts`, contract 2): `resolveRepo`, `defaultBranch`, `findPr`, `openPr`,
`getPr` (with the pull request's `title` and the reviews' decision, `review`, when the host says them), `updatePr`
(its title or body only; contract 2, and a code host without it still starts), `checks` (every check of a commit, each with `required` from the branch's protection and rulesets, and
`required_known: false` when those cannot be read), `failedLogs` (the tail of each failed check's log, 64 KB at
most), `rerunFailed`, `ready` and `merge` (of exactly `expect_head_sha`: a head that moved is refused, never merged).
`host.project.repos` names the project's own repository as the node knows it, so a plugin needs no option to name it:
the clone URL of the project's catalog, else the `origin` of its main checkout as it was when the project's identity
was made (by `project add`, or by the first kodel process of a project no node serves, before any run of it has a
worktree), without a credential. That `origin` is pinned then, as its configuration writes it (no `url.*.insteadOf`
applied), in `origin-pin.json` in the project's folder under the state base (a record of format `v: 1`; one that cannot
be read or is newer is refused, never taken for "no remote"); nothing read later pins it, so an `origin` added or
re-pointed after that is never taken, and a project whose identity was made before the pin existed, or whose checkout
had no `origin` then, has none until the person gives its repository a clone URL in the project's settings (Settings →
Repositories), which also changes it. Never git's configuration as it is now, nor the checkout's other remotes: a run's
worktree shares `.git/config` with the main checkout, so an agent that re-points `origin` there would otherwise point
the tracker and the code host, which act with the person's sign-in, at another repository. The node's push, the fetch
of a run's base branch, the sync of the checkout and the node's readiness check go to the same address. A push goes
from an empty repository of the node's that borrows the run's objects, so no rewrite of the run's repository applies to
it; a fetch into the main checkout is not made when a `url.*.insteadOf` of the repository's own configuration (local,
worktree, or a file it includes) rewrites the address (the person's global and system rules stay theirs), and the base
of a new worktree is fetched into a ref of the node's own (`refs/kodel/base/<branch>`), which a failed fetch falls back
on, never `refs/remotes/origin/*`. The engine reads every answer against the contract, so a plugin that answers something else fails
closed with `CODE_ADAPTER_FAILED`. Push is not part of it: the node does it. What the engine does with a code host
(the nodes `pr`, `ci` and `merge`, the push, the gate, the agent's CI tools) is in `docs/code-host.md`.

The node picks the code host of a remote (`openCodeHost`): the trusted plugin source of the project whose
`code.hosts` holds the remote's host, else the bundled GitHub plugin for `github.com`. A source that names the host
but is not trusted is refused with its reason, never replaced by the bundled one.

## Policies

Every task source, the local tracker included, has three policies:

| Policy | Values | Default |
| --- | --- | --- |
| `create`: who may create tasks there | `off`, `person`, `agent` | `agent` for the local tracker, `off` for a plugin |
| `transition`: who may move their status (`agent` lets the engine's `tasks.on_run` move it too) | `off`, `person`, `agent` | the same |
| `autostart`: which of its tasks Autostart puts in the Queue by itself (`docs/serve.md`, "The Queue") | `off`, `all`, or `{ labels: [...], match: any \| all, status?: <status> }` | `all` for the local tracker, `off` for a plugin |

- **Kept by the node, changed only by a person** (T-48 as revised on 2026-12-07): in the record
  `<state base>/trust/<project folder>/_policies.json`, beside the trust records and outside the history base an agent's
  sandbox opens. The window's plugin settings (**Task sources**) and `kodel plugin policy` on the node change them; the
  window's change is written to the node's audit. No tool of an agent does, and the settings file does not decide them.
- **A change never resets trust.** The trust pins the code, the manifest and the source entry without its policies.
- **Your earlier settings keep working.** A source whose `create` and `transition` sit in `settings.yaml` (as before
  this change) keeps those values until the node keeps its own: adding a plugin and trusting it write them to the
  node's record. A trust given before this change still holds and, while it does, pins those values in the file, as it
  did.
- **`autostart`** is checked by the core where Autostart chooses what to put in the Queue (TASK-NBWQ), for every tracker
  alike; the plugin takes no part in it. A task it does not take stays in the Backlog with the mark `source off`, and a
  person still puts it in the Queue (`Queue →`, `kodel queue add`) or starts it by hand: a task in the Queue is not
  asked its source's policy. It comes on
  top of the approval rule, not in its place: a task an agent made or changed still waits for `kodel task approve`.
  Labels compare without case. A condition by labels needs a tracker that keeps labels (`capabilities.labels`; the
  local tracker does); for one that does not, the window and the command refuse it.

```bash
kodel plugin policy                                   # every source and its policies (only reads)
kodel plugin policy github --autostart kodel,ready --match all --status todo
kodel plugin policy local --create person --autostart off
```

## The plugin catalog

The plugin catalog is a list of plugins Kodel can install in a few clicks: ours (**By Kodel**) and others'
(**Community**). It is a static index, `https://releases.kodel.ai/plugins/v1/index.json`, built from the catalog
repository; a plugin or a version is added there by a pull request, with no release of Kodel. It is not the node's catalog of connectors (`docs/connectors.md`), which is the person's own file.

**The node keeps a copy.** `kodel daemon` downloads the whole index at its start, every 6 hours, and when the window
asks for a copy older than an hour, into `<state base>/registries/kodel/` (a cache: deleted, it is downloaded again).
Nothing the person looks for or installs goes to the catalog. A failed download never replaces the copy: the window
shows the copy with its date (Install then needs the network for the code), and a catalog in a format this kodel
does not read says to upgrade Kodel. `KODEL_CATALOG_URL` in the node's environment points a stand or a test at
another index.

**Browse** (Plugins → Browse) lists the copy, searched and filtered in the window. A card opens the plugin's panel:
what it gives, its screenshots, its README, what it may do, its versions with their dates. GitHub, which comes with
Kodel, is a card of By Kodel too.

**Install is trust.** Install opens a plaque: what the plugin may do (red lines for commands, pushes and the like),
the projects to turn it on in, the settings its trust needs (an address its network names, set once for the node or
per project, as the manifest's `scope` says), and Replace when a plugin of the same id is installed from elsewhere.
A Community plugin with red lines asks for "I understand…" first. Install then makes one record of the plugin
(below, "One plugin, one record"), trusted and turned on in the projects ticked, in one decision of the person. Before
anything is written the node fetches the code once, at the catalog's commit, and refuses it when its tree is not
the one the catalog lists, when it asks for more than the plaque showed, or when the settings do not fit. No plugin
code runs to install it. Secrets and sign-ins come after, in the plugin's panel.

**The mark of the catalog.** A plugin installed from the catalog keeps `catalog:kodel` as its ref (a colon is never in
a git ref, so it is never taken for a branch). It is a plugin of the catalog only while its repository and folder are
the catalog entry's; otherwise it is "outside the catalog". A plugin of the catalog follows the catalog's versions:
an explicit ref (`--ref`, `{ ref }`) is refused, and untrusting it keeps the mark and its code at the catalog's commit.

**Installed** (Plugins → Installed) lists every plugin of the node, one row each, in three groups: **By Kodel**
(GitHub, which comes with Kodel, and ours from the catalog), **Community**, and **Outside the catalog** (a git URL, a
folder, a plugin developed on the node). A row says where it comes from, where it is used and its state in a word
(Working, Not used, Waits for trust, Changed, Update available, Cannot be read), with the one action that moves it on
(Update, Review and trust, Add to projects). A click opens its panel, with the header of a plugin's card
(**Settings**, **Project settings**, **Remove**, below "One plugin, one record"): the update, its Description and
Permissions, **Where it works** (the projects it is on in, with what is on there and links to where each part shows:
Task sources, Connectors, Pipelines), and its versions with their dates. Review and trust opens the node's settings,
Plugins, at it. Remove takes its record off the node (its secrets stay).

**Updates come in the background and are always the person's.** After each download of the catalog that worked, the
node looks at its plugins of the catalog one by one: for each, the newest version of the copy this kodel runs, above
the one in use (never below it). Its code is fetched at the catalog's commit and kept as an offer only when its tree
and its permissions are the catalog's; nothing of it runs and nothing is updated. A plugin that is not trusted, or one
whose check fails (no network, code that is not the catalog's), is skipped and the pass goes on; the node's log says
why. The offer shows as Update in Installed and in Browse. **Update** in the panel shows the versions, What's new, and
each permission the new version adds with its own **Allow**: the button says what is allowed with it, and an added
permission not allowed stays off. The node checks the update again as an install: the version is in its copy now, at
that commit, for this kodel, with the catalog's tree and permissions, and newer than the one in use.

At the terminal: `kodel plugin installed` lists the records (a plugin of the catalog says so, and names an update
found); `kodel plugin update <id>` of a plugin of the catalog looks for the newest version in the node's copy (it says
when there is no copy, or how old it is), shows it, and asks for each permission it adds; `kodel plugin uninstall <id>`
removes a plugin from the node. Both are the person's commands.

**Putting a plugin in the catalog.** The catalog repository has one file per plugin, `plugins/<id>.yaml`:

```yaml
id: jira
repository: https://github.com/acme/kodel-jira   # on GitHub; under kodelai, it is By Kodel
path: plugin                                     # its folder in the repository, if not the root
versions:
  - tag: v1.2.0
    commit: 3f2a91c…                             # the full commit; the tag is only a name
```

`kodel plugin catalog build <dir> --out <dir>` (or `--check`) fetches every version at its commit as a node does, reads
it as a node does before trusting it, and writes `index.json` with the files it names (icons, screenshots, READMEs and
CHANGELOGs, by their sha256). A plugin that would not install, or a manifest without a title, a
description, a license, its repository and an icon fails the whole build with the reason.

## Adding one from the window

The project's settings in the desktop app or the page have a **Plugins** section:

1. **Add** from a git repository (a url, a branch, tag or commit, and the folder inside it) or from a folder on the
   node. The node fetches it with its own git credentials (no hooks, no submodules), keeps the commit, reads the
   manifest, and adds the source. Nothing runs.
2. **Options**: a form drawn from the manifest's schema. Options that do not fit keep the plugin off.
3. **Secrets and sign-ins**: the fields of its options marked `"secret": true` and the sign-ins of its `auth`, set on
   the plugin's screen ("Secrets and sign-ins of a plugin", below).
4. **Review and turn on**: what it may do, the hosts it talks to, what it receives, its source settings, its options
   and the hash of its code. Turning it on is trust (below).

The same from a shell on the node:

```bash
kodel plugin add git@git.example.com:tools/acme-tracker.git --ref main --prefix ENG --option space=ENG
kodel secret set ACME_TRACKER_TOKEN                          # type the value (not shown), then Enter
kodel plugin trust acme-tracker
kodel plugin doctor
```

`kodel plugin update <id>` fetches the latest of the ref (or `--ref`), `kodel plugin rm <id>` removes the source, its
trust and its policies (the project's secrets stay), `kodel plugin ls` and `kodel plugin doctor` only read.

`kodel plugin doctor` checks each source: its trust, its options, its secrets, the node's GitHub sign-in when the plugin
uses it, and the tracker's own `verify` (a trusted plugin is started for it). `--json` gives the report the window reads
from `GET /v1/projects/{id}/plugins/doctor`: when a source has a problem, the project's board shows a banner with a link
to its plugin settings. It also checks a source's selection against its tracker's fields (`select` problems: a field
the tracker no longer has, `@me` with nobody signed in).

**The selection of a source** (TASK-NXKZ, `docs/tasks.md`, "Which tasks a source brings") is the person's too. The
form asks the node for the tracker's fields, the values of a long list and the count of what the conditions take
(`POST /v1/projects/{id}/source-query/fields`, `…/values`, `…/count`; the body names `source`, one of the project's,
or `draft`, the source being added, for a plugin bundled with kodel only: other code runs only once it is trusted).
A count is kept a minute per source and conditions. `POST /v1/projects/{id}/sources/{source}/selection` saves it
(checked against the fields, written to the audit), an empty one takes it away, and `POST …/plugins` takes `select`
so a new source starts with it. No command changes it: the window, or `settings.yaml` by hand. `kodel plugin policy`
shows it under each source.

## Developing a plugin on the node

A plugin can be developed on the node itself (TASK-YX58), with an agent, and used by the version a person accepted.
This is the way to write your own tools, tracker or code host without a repository of their own.

```bash
kodel plugin dev new weather            # a working folder, with a plugin of tools to start from (or --from <folder>)
kodel plugin diff weather               # what accepting it now would make: the next version, the files, what it reads
kodel plugin accept weather --note "…"  # the person: shows the same, asks, then makes v1
kodel plugin versions weather           # v1, v2, …: each named plugin:weather@v<N>
kodel plugin dev restore weather --to v1   # the person: the working folder holds v1 again
```

On disk, in the state base:

| | |
|---|---|
| `plugins/dev/<id>/` | the working folder: the files of the plugin as they are being written |
| `plugins/repos/<id>.git/` | its repository: one commit and one tag `v<N>` per accepted version |
| `plugins/versions/<id>/v<N>/` | the copy of version N that runs |
| `trust/plugins/<id>/v<N>.json` | the person's acceptance of version N: its commit and the hashes of its code and manifest |

- **The working folder is the one folder of the state base a sandbox opens** (`docs/sandbox.md`, "The working folder
  of a plugin"), to the session that develops that plugin. The repository, the copies and the records are closed to it,
  as the rest of the base is.
- **The repository is kept apart from the working folder.** kodel runs git on it outside any sandbox, so a `.git` an
  agent could write (a hook, a config with `core.fsmonitor` or a filter) would run with the node's rights. Every git
  call names the repository and the working folder, reads no system or global config and runs no hook; a `.git` in
  the working folder is a file of the folder like any other and is never part of a version.
- **Accepting is one step.** The files of the working folder are written into the repository as a tree (ignored files
  too: the version is the folder as it was tried), and that tree is what the person is shown: what changed since the
  last version, the diff, what the plugin reads, where it talks. Their yes commits exactly that tree, tags it `v<N>`,
  keeps its copy and writes the record; a folder that changed since it was shown is refused. A link in the folder is
  refused, as in any plugin.
- **A version is trusted on the whole node by its acceptance.** A place that uses it names it: `from:
  plugin:<id>@v<N>` in a task source or a code host of a project's settings, `--plugin plugin:<id>@v<N>` for a connector
  (which the person still approves and grants, `docs/connectors.md`). It needs no `kodel plugin trust` per project.
  Before each start its copy is hashed again; one that is missing or changed is made again from its tag, and one that
  still does not match the record does not run.
- **Going back** is naming an older version where the plugin is used. `dev restore` puts an older version's files
  back into the working folder, to go on from there; nothing accepted is lost.
- Publishing a plugin to a git repository or to Kodel Server comes later.

### The session that develops it

A person develops a plugin by talking to an agent about it: a session of the node, like a conversation with a
manager, named `kp-<n>` in the place of that plugin (its working folder is the place's root). The first message starts
it, the next ones continue it; idle, it frees its process, and a message continues it.

- **It runs in the node's sandbox**, its area the plugin's working folder (`docs/sandbox.md`, "The working folder of a
  plugin"): it reads and writes that folder and nothing else of the state base. With `executor.sandbox.mode: none` it
  runs as any session there does, but **without a shell**: nothing would hold a command to the working folder, so
  `Bash` is not given and is refused (its file tools stay, and are not held to the folder either).
- **Its tools:** the file tools and, in the sandbox, a shell (claude's `Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`),
  and the tools of `kodel mcp --role plugin-dev --plugin <id>`, which its holder runs outside the sandbox:
  - `plugin_check`: the folder as accepting it now would read it (the next version, the files changed, what it reads,
    where it talks, its tools), or why it cannot be accepted; no code runs;
  - `plugin_try_tool`: one tool of the folder as it is, with the arguments given, in the plugin's own process under
    Node's `--permission`, with no secret. It runs a private copy of the folder, made for that one try, inside the
    node's sandbox (the session's own code is not trusted, so the try is not either), and it is refused while the
    node's sandbox is off (`executor.sandbox.mode: none`): then `kodel plugin test --tool` at a terminal is the
    person's way to try it;
  - `plugin_versions`: the versions the person accepted.

  It has no subagent, no web tool, no decision tool, and the person's commands are refused to its shell.
- **Its rules** are the skill `kodel-plugin`, the first part of its prompt (`packages/cli/src/plugin-dev-rules.ts`):
  what a plugin is, its manifest, its limits, and how to work: say what will be built, write in small steps, check and
  try after each, and tell the person when it is ready. It never accepts a version: the person does.
- **The engine** is claude (the node's default), signed in for the sandbox (`kodel agent login claude`).

The window reaches all of it over the node's API (a paired device only; `POST …/accept` names the device in the record):

| Route | Answer |
| --- | --- |
| `GET /v1/node/plugins/dev` | `{plugins: [{id, last?, changed, problem?}]}`: `changed` is the count of files changed since the last version, `null` when the folder cannot be accepted |
| `POST /v1/node/plugins/dev` `{id, description?}` | `{plugin}`: a working folder with a plugin of tools to start from, and its repository |
| `GET /v1/node/plugins/dev/{plugin}` | `{check: {next, last?, tree, changes, summary, tools, diff}}`: what accepting it now would make |
| `POST /v1/node/plugins/dev/{plugin}/accept` `{shown, note?}` | `{version}`; `409 changed_since_shown` when the folder is not the `tree` shown |
| `GET /v1/node/plugins/dev/{plugin}/versions` | `{versions: [{version, ref, commit, accepted_at, by, note?, manifest_version}]}` |
| `POST /v1/node/plugins/dev/{plugin}/restore` `{version}` | the working folder holds that version again |
| `GET`, `POST /v1/node/plugins/dev/{plugin}/sessions` `{text}` | the conversations about the plugin, or a new one |
| `GET /v1/node/plugins/dev/{plugin}/sessions/{session}`, `…/events` (a stream), `POST …/send` `{text}`, `…/interrupt`, `…/stop` | as for a manager's conversation (`/v1/managers…`, `docs/daemon.md`) |

### The Plugins window

**Plugins** in the left column of the window lists the plugins developed on the node, each with its state (No version
yet, `v<N>`, Changed since `v<N>`, Needs attention with the reason). **New plugin** asks what it is (tools for agents, a
task tracker, a code host) and what it should do, picks a name from those words (the person may change it), creates the
working folder and starts the first conversation with that text.

A plugin's screen is the conversation in the centre and, beside it:

- **Version**: what accepting the folder now would make, read again after each turn of the agent: the next version,
  the files changed, what it may do (its tools, where it goes), the diff in
  a fold, a note, and **Accept v<N>**. A folder changed after it was shown is refused and shown again.
- For a plugin of tools, the last version as a connector of the catalog: **Add to connectors**, or **Use v<N>** when the
  connector of the same id runs another version; the connector then waits for the person's approval of its tools
  again (`docs/connectors.md`). A connector of the same id from another source is left alone.
- **Accepted versions**: each with its date, who accepted it and its note; **Use** moves the connector to it (a rollback
  is using an older version), **Restore files** puts its files back in the working folder to go on from it (what the
  folder has that is in no version is lost, and the window asks first).
- **Conversations**: the earlier conversations, and **New** for another one on the folder as it is.

### When an agent proposes a plugin

An agent that sees a plugin would help says so to the person instead of writing one: the node's manager with
`manager_propose_plugin {kind, idea, why, project?}`, the agent of a run with `pipeline_propose_plugin {kind, idea, why,
run_id?}`. `kind` is `tools`, `tracker` or `code-host`. The proposal is kept on the node, its words redacted, in
`<state base>/plugins/proposals/<id>.json` (20 at most wait at once), and nothing is created or started.

In the manager's conversation the proposal is a card (`ui://kodel/plugin-proposal`), shown by `manager_propose_plugin`
itself (`show_plugin_proposal {proposal}` shows it again while it waits): the kind, who proposed it, and the agent's own
words, marked as such, with **Start developing** (the Plugins window, New plugin filled from it) and **Dismiss**; once the
person is done with it the card says so. It is the one card that shows an agent's words, since they are what is judged;
the node redacted them when it kept the proposal.

The Plugins window shows them above the list, under **Proposed by agents**, with who proposed it, for which project and
why; the count beside **Plugins** in the left column says how many wait. **Start developing** opens New plugin filled with
the proposal (the reason goes with the first message to the agent) and is done with the proposal once the conversation
starts; **Dismiss** is done with it. The calls: `GET /v1/node/plugins/proposals` and `DELETE
/v1/node/plugins/proposals/{proposal}` (a paired device).

## Trust

A plugin runs only after a person trusted its **exact code, manifest and source entry** (`from`, `prefix` and the
options its network links to, below; not its policies, above, and not its selection, `select`). Any change of any of
them turns it off until it is trusted again; `trust` then shows what changed, and the files that changed.

- From a terminal on the node's machine: `kodel plugin trust <id>`. From the window: the button, on this machine's
  node or a remote one. A paired device has the rights of the node's socket (TASK-PSBC, `docs/web.md`); the record
  and the audit name the device. A stolen device credential can therefore run code on the node; revoking the device
  (`kodel web revoke`) ends that.
- The window sends back the hashes it showed; a plugin that changed in between is refused, not trusted.
- The records are in `<state base>/trust/`, the copies that run in `<state base>/verified/`, beside and never inside
  the history base `<state base>/projects/`. An agent's sandbox opens `<state base>/projects/<project_id>/` only: one
  opened for the whole state base can write the records.

What this holds against: a cloned repository, a pulled branch, an agent that writes only the repository and its
history folder (your settings included). It does not hold against an agent with an unsandboxed shell of your user.

### What the trust holds

The trust of a plugin (part 4 of the plugin api) also holds this:

- **The trust pins the commit.** A git source is always kept as `git:<url>#<commit>`, whatever branch or tag the person
  named; a tag that is rewritten later never changes the code that runs.
- **Options are set before or after the trust** without touching it, except an option its `permissions.network` links
  to (`{ "option": "api_url" }`): its value is pinned, and a change asks for the person's trust again, with the host.
  Secrets and sign-ins are never part of the trust.
- **One line per permission.** `kodel plugin ls --json` and the window list what it may do (`permissions`: each host,
  path, command, `push`, secret and sign-in, with a stable `key` and a risk, red for commands, `push`, `"**"`, files git
  ignores and the node's GitHub sign-in). The person turns any of them off, at the trust
  (`kodel plugin trust <id> --off <key>`, added to the cuts made before, which a new trust keeps) or later (`kodel plugin grant <id> --off <key>`, `--on <key>`; the window's
  switches, `POST /v1/projects/{id}/plugins/{plugin}/permissions` with `{ off: [keys] }`). A permission that is off
  behaves as if the manifest had not asked for it: the call is refused (`PLUGIN_PERMISSION_DENIED`,
  `PLUGIN_NETWORK_DENIED`), a secret that is off is not given, a sign-in that is off is not declared.
- **Update is the person's trust in the new version.** `kodel plugin update <id>` (the window's Check for updates,
  `POST …/update` with no body) looks for something newer along the ref it was added or last updated with
  (`<state base>/trust/<project folder>/<id>.ref.json`): the newest semver tag above it for a tag, the newest commit for
  a branch (`--ref`, `{ ref }` name another). It fetches it and shows what changes:
  the version, tools, steps, checks, sign-ins, its `CHANGELOG.md` (without control or bidi signs), and, apart, the
  permissions it adds or whose meaning it changes (a sign-in that becomes the node's GitHub sign-in, other scopes,
  another default host of a linked option). Updating (`POST …/update` with `{ version, commit, allow }`, the commit
  shown required, or yes at the terminal) moves the source to the new commit and
  trusts it at once: the person's cuts carry over, and each added permission is granted only when the person ticked it
  (`allow`); the others stay off. The tag of the version in use pointing at another commit is a warning, never an
  update. A folder that changed is trusted again as a whole.
- **Revoking reaches what runs.** Untrusting, removing the plugin, changing its permissions or updating it writes or
  removes its record: every process of the plugin started under the old record stops (the node's own at once, an
  agent's server at its next call and within five seconds without one), and no call starts it again until the person
  trusts it. The same holds for a plugin of tools served as a connector: `kodel connector unapprove`, `rm`, a change of
  its entry and a project's `revoke` stop its processes.
- **Every decision is audited:** `<state base>/trust/<project folder>/audit.jsonl` has one line per trust, update,
  change of the permissions, untrust and removal, with who made it, the version, the code's hash, the keys off and,
  for an update, what was allowed and what withheld. The node's audit (`web/audit.log`) has the window's calls too.

Only a person trusts, updates and grants: `kodel plugin trust|update|grant|untrust|rm` refuse to run without a
terminal and inside an agent's session, the routes are a paired device's, and no MCP tool does any of it.

### One plugin, one record

A plugin is installed once on the node and trusted once there. Its parts are then turned on project by project:
**Tasks** (a task source), **Tools** (tools for the project's agents), **Steps** (its kinds of steps and checks) and
**Code** (pushes and pull requests through it). Only the parts its manifest has can be turned on. A part is on, off
with a reason (the migration or the person turned it off), or absent (the plugin was never there). The difference
matters to the code host: a Code part that is off refuses with its reason, while an absent one leaves `github.com`
to the bundled GitHub plugin.

- **In the window.** A plugin's card describes it: its Description (the manifest's `description`, then one line per
  thing it brings: tasks, pull requests, the tools of agents, each kind of step), its Permissions (read only; a
  permission turned off at the terminal shows as off) and its Version. Its header leads to where it is set up:
  **Settings** opens the node's settings, **Plugins**, at it (trust, the node's options, secrets and sign-ins), and
  **Project settings** lists the node's projects and opens the chosen project's settings, **Plugins**, at its row: a
  box per part (the bundled GitHub has one box, **Pull requests**, over its Tools, Steps and Code; its issues are a
  task source), the reason of a part that is off, and Turn on. A part turns on only as its settings were shown: where a
  project's settings link a host other than the node's, the row shows them first. A plugin that is not trusted turns
  nothing on. **Remove** (red, in the header) removes it from the node; the bundled GitHub has none. Plugins →
  Installed lists the records ("The plugin catalog", above); a record's panel has the same header, the update the node
  found, **Where it works** (the projects it is on in, with links to where its parts show) and its versions. Connectors lists a record's tools as the plugin's row ("Plugin"):
  there is nothing to approve there. A project's Grant and Revoke of that row turn its Tools part on and off.
- **At the terminal.** `kodel plugin install <git url|folder|builtin:name> [--ref]`, `kodel plugin trust <id>` (with
  no task source of the plugin in the project, it is the node's trust), `kodel plugin enable <id> [--parts
  tasks,tools,steps,code] [--project <dir>]`, `kodel plugin disable <id> [--parts …]`, `kodel plugin untrust <id>`,
  `kodel plugin uninstall <id>` to remove one from the node, and `kodel plugin installed` to list them. All of them but the list are the person's commands: they refuse to run
  without a terminal. `kodel connector approve` of a record's connector refuses and names `kodel plugin trust`. A
  project outside the node's registry is turned on only from the terminal, in its folder.
- **The routes** are a paired device's. Every change first moves the plugins of an older kodel into their records:

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/v1/node/plugins/installed` | the records, each with its parts in every project |
| POST | `/v1/node/plugins/installed` | install from `git {url, ref, path}` or a `folder` (`builtin:<name>`); not trusted |
| GET | `/v1/node/plugins/installed/<plugin>` | one record: its state, what a trust shows, its projects, a newer version found |
| DELETE | `/v1/node/plugins/installed/<plugin>` | remove it from the node; a project's task source line then says it is not installed |
| POST | `/v1/node/plugins/installed/<plugin>/trust` | trust it as shown (`shown`: the hashes the view gave), with `off` |
| POST | `/v1/node/plugins/installed/<plugin>/untrust` | take the trust away: nothing of it runs anywhere |
| POST | `/v1/node/plugins/installed/<plugin>/permissions` | the permissions turned off |
| POST | `/v1/node/plugins/installed/<plugin>/options` | the node's options; a change of a host makes it "changed" until trusted again |
| POST | `/v1/node/plugins/installed/<plugin>/update` | update to the version the node found, trusting it as shown (`shown`: the offer's hashes); `allow`: the added permissions the person ticked; a plugin of the catalog is checked against the catalog again |
| POST | `/v1/node/plugins/installed/<plugin>/projects/<project>` | turn `parts` on, as `shown_config` (the row's `config`) |
| DELETE | `/v1/node/plugins/installed/<plugin>/projects/<project>` | turn parts off (`?parts=tools,steps`; all of them without it) |

The list and one record say where a plugin comes from (`group`: `kodel`, `community`, `outside`) and, for a plugin of
the catalog, what the catalog says of it (`catalog`: its title, description, icon and versions with their dates). The
catalog's own routes are a paired device's too:

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/v1/node/catalog` | the node's copy: its state and date, and a card per plugin with what the node has of it (`installed`, with `update` when a newer version was found) |
| GET | `/v1/node/catalog/<plugin>` | one plugin of the copy, its versions and their permission lines |
| GET | `/v1/node/catalog/<plugin>/text?file=readme\|changelog[&version=]` | its README or a version's CHANGELOG |
| GET | `/v1/node/catalog-assets/<sha256>` | a picture the copy names, as `{ png_base64 }` |
| POST | `/v1/node/catalog/<plugin>/install` | install it, trusted and turned on: `{ version, shown, confirmed, options, projects, replace }` |

### Upgrading: one record per plugin

A node keeps one record per plugin: `<state base>/plugins/installed/<id>.json` holds its source, the person's one trust
of it, the permissions turned off, its options, and per project which parts are on (its task source, its tools, its
steps, its code host). The trust files of the projects (`<state base>/trust/<project folder>/<id>.json`) and the
approval of a plugin's connector (`<state base>/trust/connectors/<id>.json`) are what an older kodel kept.

- **Who moves them.** `kodel daemon` at its start, `kodel plugin migrate`, and every person's command of `kodel plugin`
  and `kodel connector` before it acts. `kodel mcp`, `kodel task` and an agent's session read the old files as if they
  were moved and write nothing.
- **What moves.** A part is on where it ran before: a trusted task source turns on its `tasks` part (and `code`, when its
  manifest names a code host), an approved connector granted to a project its `tools` part (and `steps`, when the
  connector's id is the plugin's). A project whose plugin came from other code than the record's keeps its part off,
  with why. A connector whose approval does not hold stays in the catalog, where the person approves it. The node's
  options of a record are its connector's (the manager keeps its `api_url`).
- **What an older kodel sees.** The settings of each project the migration took a plugin out of go to version 4 (their
  plugin lines name the plugin, never its code or options), and the catalog it took a connector out of goes to version
  2: an older kodel answers "upgrade kodel" for them instead of running without the plugin. Nothing is kept to undo
  it.
- **The old trust files** stay until the person's first decision on the plugin in this kodel (trust, untrust, update,
  a change of its permissions or options, removal): it removes them in every project, and the connector's approval,
  so a process an older kodel started under them stops.
- **Secrets** of the same code meet in the record's place: the bundled GitHub plugin's tools kept theirs under kodel's
  folder, its task source under `builtin:github`, and a project's tools under its folder where its task source used
  its id in the registry. A value both places held keeps the one set last, and the node's audit names the field (never
  the value). Secrets set for another source of the plugin are not given to the record's.

## Secrets

A project's secrets (TASK-PSBC) are one store and one screen for everything of the project that needs a token or a
password: the window's **Project → Settings → Secrets**, or `kodel secret ls|set|rm` in a terminal on the node.

- **Kept by the node, for one project.** `<state base>/secrets/projects/<project>.json`, mode 0600, beside and never
  inside the history base and every repository. Another project of the same node, and its agents, never see it.
- **Written, never read back.** A secret has a name (`GITHUB_TOKEN`), a value that is never shown again, who set it
  (`local`, or the device) and when, and its expiry where you give one. The window sees only that; the audit line
  names the device and the secret, never the value. Any paired device may set one (`docs/web.md`); revoking the device
  takes that away.
- **Used by name, never copied:**
  - a connector of the project reads the secrets its entry names (`docs/connectors.md`); a plugin's secrets are its
    own ("Secrets and sign-ins of a plugin", below);
  - the project's agents, and the command steps of its runs, get the secrets marked **the agents get it** (`--agents`
    in the terminal), and only those, only when they work under the project's root (its runs' worktrees too);
  - a clone with a token from the window keeps that token as such a secret (`docs/web.md`, `POST /v1/projects/clone`);
    a clone with the node's GitHub sign-in keeps a **link** to it instead, read each time it is used (`docs/daemon.md`,
    "Connect GitHub").
- **Redacted everywhere.** The node redacts every value it keeps, as a literal, from everything it writes: the
  history, the audit, the answers, the agents' sessions. An agent is told the names of the secrets it got
  (`KODEL_SECRET_NAMES`, never a value), so the kodel it runs (its MCP server) redacts those values too, the results
  of its steps included.
- **Expiry.** Give the date a token stops working (a GitHub token shows it where it is made); the screen warns seven
  days before and after, and the node's readiness has a row for each such secret.
- **At once.** A change from the window reaches the plugins, the next agent and the redaction at once; one made with
  `kodel secret set` in a terminal at the node's next change of a plugin or a secret, or its next start.

An interactive agent you start yourself has whatever your shell has: keep a token in the project's secrets, not in your
shell.

For `git push`, the checkout needs a credential helper that reads the variable: clone the repository from the window
with a token (`docs/web.md`), or add one yourself: `git config credential.https://github.com.helper '!f() { test
"$1" = get && test -n "$GITHUB_TOKEN" && echo username=x-access-token && echo "password=$GITHUB_TOKEN"; }; f'`.

Later, not now: a GitHub App in place of the OAuth sign-in, references to an outside vault
(`op://`, `vault://`), and a value encrypted to the node's key behind a TLS proxy.

## Secrets and sign-ins of a plugin

A plugin (docs/plans/plugin_api_design.md, sections 5 and 6) declares its secrets as option fields with
`"secret": true` and its sign-ins in `auth`. The node keeps both, and the plugin never sees how.
They are kept for the plugin the person trusted in the project: one not trusted, or changed since it was trusted, is
refused (`PLUGIN_UNTRUSTED`), and nothing of a sign-in (its addresses, hosts, client id) is read from a manifest
edited after the trust. They are kept per source of the plugin (its git address, its folder; not its version), in
`<state base>/secrets/plugins/<id>/<source hash>/`: a plugin of the same id from another source never gets them.

- **Secrets by scope.** `options.json` there, mode 0600: a field of `"scope": "node"` (the default) has one value for
  every project of the node, a field of `"scope": "project"` one per project (by its id in the node's registry). The
  value is written, never read back: `kodel plugin options <id>` and the node's API show who set it and when. A secret
  is never in the project's settings: a required one is not asked there, and one written there by hand is never taken.
- **Sign-ins.** A sign-in of `provider: oauth2` is run by the node, never by the plugin, with a flow of `flows` this
  kodel knows: the device flow (RFC 8628) today. A way the node does not know is no error of the manifest; when none of
  `flows` is one it knows, the sign-in is said to come in a later version. Every address of a sign-in is `https`,
  never an internal one, written or resolved; the page the service sends the person to (`verification_uri`) must be on
  one of the sign-in's own hosts of the manifest, else the sign-in is refused. A code is waited for 30 minutes at most,
  polled every 5 seconds at least, and a service out of reach five polls in a row ends the sign-in. The tokens are kept
  in `sign-ins.json` there, mode 0600, one per node, and renewed by the node with the refresh token five minutes
  before they expire (a refused renewal is tried again a minute later at the soonest); a terminal only reads them;
  **Sign out** removes them. The token goes over `https` only. The manifest's `client_id` is the default: a person
  sets their own OAuth app (client id and, if it needs one, a secret) for the sign-in. It is kept with the sign-in's
  addresses of the moment and used only while the manifest names the same ones, so its secret never goes elsewhere; a
  change of the client id ends the sign-in made with the other.
- **The node's GitHub sign-in** (`provider: github`) is the one the node already has (`docs/daemon.md`, "Connect
  GitHub"). The plugin never gets that token: `fetch(url, { auth: "github" })` has the node add the header, and only
  for `github.com`, `api.github.com` and `uploads.github.com` over https; any other host is refused, and
  `ctx.auth.token("github")` is `PLUGIN_PERMISSION_DENIED`. A plugin with it acts with every right of the node's sign-in
  on those hosts.
- **Required.** A required secret that is not set, or a required sign-in the person has not signed in to, is what the
  plugin waits for (`…/auth` lists it).
- **Redacted.** Every secret and token value kept here is redacted like a project's secret, from the moment the node
  sets or renews it; a value a terminal set is redacted before the node gives it to a plugin.

A running plugin gets them as `ctx.options`, `ctx.auth` and `fetch(url, { auth })`; it does not start while a
required one is missing. They are set on the plugin's screen in the window, through the node's API or in a terminal.

The node's API (`docs/web.md`): `GET /v1/projects/{id}/plugins/{plugin}/auth` (the secrets and sign-ins, never a
value, and what the plugin waits for), `POST …/secrets` (`{ field, value }`) and `DELETE …/secrets/{field}`,
`POST …/sign-ins/{name}/start` (the code and the page to enter it on; ask `…/auth` again to see how it went),
`POST …/sign-ins/{name}/sign-out` and `POST …/sign-ins/{name}/client` (`{ client_id?, client_secret? }`, `null` takes
one away). In a terminal on the node: `kodel plugin options <id>` lists them, and
`kodel plugin options <id> --set-secret <field>` asks the value without showing it (or reads it from piped input);
`--rm-secret <field>` removes one. A plugin of tools served as a connector of the node (`docs/connectors.md`) is found
the same way, by its manifest's id, once its connector is approved; its process gets its secrets and sign-ins at each
call.

## Writing a plugin

```text
acme-tracker/
  kodel-plugin.json
  plugin.ts            # or plugin.mjs; relative imports only, no node_modules (bundle what you use)
```

```json
{
  "id": "acme-tracker",
  "version": "0.1.0",
  "api": 1,
  "entry": "plugin.ts",
  "permissions": { "network": [{ "option": "base_url" }] },
  "options": {
    "type": "object",
    "properties": {
      "base_url": { "type": "string", "format": "url" },
      "token": { "type": "string", "secret": true, "title": "API token" },
      "space": { "type": "string" },
      "components": { "type": "array", "items": { "type": "string" } }
    },
    "required": ["base_url", "token", "space"]
  },
  "tasks": {
    "capabilities": { "subtasks": true, "runs": "attach", "comment": "append", "fields": true, "priority": true, "types": true }
  }
}
```

```ts
import type { KodelPlugin, TrackerContext } from "@kodel-ai/plugin-api"; // types only; erased

type Options = { base_url: string; token: string; space: string };
const opts = (ctx: TrackerContext) => ctx.options as Options;

export default {
  setup(host) {
    // Every method gets the call's ctx last: its options (the secret `token` too), its signal, and `ctx.prefix`, the
    // source's prefix (ENG here, so keys are ENG-12).
    host.tasks.provide({
      resolveKey: async (input) => (/^[A-Z]+-\d+$/.test(input) ? input : undefined),
      schema: async (_q, ctx) => /* statuses, priorities, types, fields */ fetchSchema(opts(ctx), ctx.signal),
      create: async (t, ctx) => /* … */ createTask(opts(ctx), t, ctx.signal),
      get: async (key, ctx) => /* undefined for a task outside the space */ getTask(opts(ctx), key, ctx.signal),
      list: async (f, ctx) => listTasks(opts(ctx), f, ctx.signal),
      update: async (key, p, ctx) => updateTask(opts(ctx), key, p, ctx.signal),
      verify: async (ctx) => ((await whoAmI(opts(ctx), ctx.signal)) ? [] : [{ message: "the token is not accepted" }]),
    });
  },
} satisfies KodelPlugin;
```

- A tracker that keeps labels declares `"labels": true` among its capabilities: it then returns `labels` on its tasks
  and summaries, takes `labels` in `create` and `update` (the whole list) and filters `list` by `label`. A source's
  `autostart` condition by labels needs it.
- A tracker that filters and orders declares `"query": true` (TASK-NXKZ, `docs/tasks.md`, "Which tasks a source
  brings"). It then provides `queryFields()` (the fields a selection filters and sorts by, and `me`, the signed-in
  user), `queryValues({ field, q, limit })` for a field with `search_values`, and `count({ where })`
  (`{ matched, total, exact }`), and `list` honours `where` and `order`: `where` holds for the tasks in `todo` and
  `progress` only, the done ones of the same call come without it, and the last tie of an order goes to the key.
  The ids of the values of `label`, `type` and `priority` are the text the task's summary carries, so Kodel checks
  those conditions again on what it gets. A kodel from before this flag refuses the manifest. A tracker without it
  shows no Filters or Order in the window.
- `ctx.prefix` is the source's `prefix` (`ENG` of `ENG-12`): the keys the tracker makes carry it, since Kodel
  routes a key to the source that owns its prefix.
- `provide` takes a plain object or an instance of a class (methods on its prototype count); an own function that is
  not a tracker method is refused, so a misspelt method name does not go unnoticed.
- A type-only import (`import type … from "…"`, `export type … from "…"`) is erased before the code runs and may name
  a package; any other import of a package is refused.
- The contract is `TaskAdapter` (`packages/pipeline-core/src/tasks.ts`, `docs/tasks.md`, "Writing an adapter").
  Throw an error with a `code` from the task codes (`TASK_AUTH_FAILED`, `TASK_RATE_LIMITED`, `INVALID_TASK`,
  `TASK_NOT_FOUND`, …); anything else becomes `TASK_ADAPTER_FAILED`.
- A plugin that serves part of a tracker (one space, some components) enforces it in `list`, and answers
  `undefined` from `get`, `update` and `resolveKey` for a task outside it; the fields that define the part are not
  writable.
- Never print to stdout: it is the protocol. `console.*` and `host.log` go to the plugin's log
  (`<state base>/plugins/logs/<id>.log`, redacted).
- The process reads only its own folder and writes only `host.storageDir` ("The runtime", below).

### The runtime

A plugin (`docs/plans/plugin_api_design.md` until the guide is written) runs so:

- **Node 25 or later**, always: an older one refuses to start it and says which Node to install (or to name in
  `KODEL_NODE`, the node binary itself: the sandbox shows it even in `~/.local` or of nvm, but not what a shim of
  asdf, Volta or mise starts). Its `--permission` has no `--allow-net`, `--allow-child-process`, `--allow-worker`, `--allow-addons`
  or `--allow-wasi`: the process has no network, programs, workers or native code, and only the base variables of the
  environment (`PATH`, `HOME`, `LANG`, …; its secrets are options, never variables).
- **In the node's sandbox**, always (the one of `command` steps, `docs/sandbox.md`), in an area of its own under the
  temporary folder (`<tmp>/kodel-plugins/<plugin>-<hash of the project>`, used only when it is the node's user's own
  and `kodel-plugins` is closed to others): each process gets a fresh copy of its code and of the host script in a
  folder of its own there, removed when it ends, and every process of the plugin and project shares its `storageDir`
  (a cache: emptied past 1 GB when no process runs on it). With the sandbox off
  (`executor.sandbox.mode: none`) it runs where it is.
- **One process per plugin, project and role**, started at the first call, stopped after 10 minutes without one, started
  again when its options, permissions or code change; the calls the old process has finish there. At most 8 calls go
  to a process at once; a call past its deadline fails with `PLUGIN_TIMEOUT`, its `ctx.signal` fires, and a process
  that does not let go of it within 10 s is ended. Its heap is capped at 512 MB.
- **Roles.** The plugin's code is one; the host starts a process for each role it needs and runs the same `setup` in
  each (`host.role`): `steps` (checks and hooks of a step, in the run's host), `tools` (an agent's tools, in its
  `kodel mcp`), `views` (calls of the plugin's pages and `host.refresh`, in the node), `sidecar` (beside the agent,
  `sidecar` of the manifest), and the tracker's and the code host's own. A call of the `views` process is read only:
  the node refuses whatever would change the run's working copy (`PLUGIN_PERMISSION_DENIED`), whatever the
  permissions say.
- **`setup(host)`, then handlers of `(input, ctx)`.** `ctx` is the call's: `options`, `project` (`{ id, repos }`),
  `signal`, `auth`, `caller` (`agent`, `engine`, `view`, `refresh`), `facts` (this plugin's facts of the step and
  `facts.set(key, value)`), `step.status(text)` and, inside a run, `run`: who the run is (`id`, `attempt`, `round`,
  `task`, `step`, `repos` with `branch`, `base` and `head`, also for a finished run), `run.status(text)`, and
  `run.workspace`, its working copy (`read`, `files`, `diff`, `exec`, `write`, `apply`, `push`, `head`, `fetchBase`),
  absent when the call may not act on it. A check's `ctx.check` holds what the engine kept between its asks
  (`started_at`, `waited_s`, `poll`, `previous_facts`). `host` is the process's: `tools.handle`, `tools.result`
  (`{ content, data?, display?, icon? }`), `tasks.provide`, `code.provide`, `permissions.check`, `refresh`, `role`,
  `limits`, `log`, `storageDir`; there is no `supports`: a node and its plugins change together. Facts and statuses are
  taken by the node and journaled from part 4 of TASK-RDET on. `import "@kodel-ai/plugin-api"` is answered by the host
  (`PluginError`, `isPluginError`); any other package is refused.
- **Every call carries an id the node issued**, bound to the plugin, the project and the run; what the plugin asks of
  the node names it, and the node answers only while that call goes (a timer that outlives its call gets
  `PLUGIN_CANCELLED`).
- **The network goes through the node.** `globalThis.fetch` is replaced before the plugin's code is imported; the node
  checks every request against `permissions.network` and makes it: it connects to the address it checked, checks every
  redirect again and drops `Authorization`, `Cookie` and `Proxy-Authorization` when the origin changes, refuses an
  internal address (loopback, private, link-local, every written form of them) unless an entry names it or an option
  the person set leads to it (a value of the person's, not the manifest's default; never in an agent's try), never
  opens the node's own ports, goes through the node's proxy
  (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) to the checked address, and caps both bodies at 10 MB (the response after
  it is decompressed, through at most 3 encodings). 8 requests at once at most, and at most 100 MB of bodies kept with
  the node for a process at once. Only a token is a method or a header name; a chunked body is read strictly. Only
  the statuses 301, 302, 303, 307 and 308 are followed. A line the process writes is cut by the node at its limit
  (4 MB on stdout, which ends the process; 4,000 bytes of the log).
- **Dynamic tools** (`"dynamic_tools": true`): `host.tools.dynamic(fn)` gives the list, `host.tools.changed()` asks
  for it again; the node reads and checks the list, serves it beside the manifest's
  tools and tells live sessions (`docs/connectors.md`, "Tools that change"). A manifest that declares `dynamic_tools`
  and a `setup` that never calls `host.tools.dynamic` stop the plugin (`PLUGIN_INVALID`).
- **Errors** have one form both ways: `{ code, message, details?, retryable? }`. A plugin's own code is capitals, digits
  and `_` without `PLUGIN_`; a plain `Error` is `PLUGIN_FAILED`. The codes of the environment (`ENV_AUTH_EXPIRED`,
  `ENV_NO_ACCESS`, `ENV_UNAVAILABLE`, `ENV_REJECTED`, `ENV_NOT_FOUND`, `ENV_RATE_LIMITED`) say that the step cannot go on
  without the person; another code starting with `ENV_` reaches Kodel as `PLUGIN_FAILED`.
- **Pages in the window.** An entry of a place with `html` is the plugin's page in a sandboxed frame
  (`sandbox="allow-scripts"`, an opaque origin) of the node's frame host (`/frame.html`): the window fetches the page
  through the API and the host writes it with the kit's styles and the bridge, under a policy of its own (no network,
  no forms, no `<base>`, framed only by the window). A page is one self-contained HTML file: `const app = await
  kodel.connect({ kit: 1 })`, then `app.onData`, `app.callTool` (the views lane), `app.openLink` (https by
  `permissions.links`, which the person granted with the plugin, so it asks nothing; only on the person's click in the
  page, and where the browser cannot tell a click, after the person read the whole address; `kodel://` inside the
  window), `app.setTitle`
  (60 signs, beside the plugin's name), `app.hide`/`show`, `app.resize`, `app.args` (a panel's arguments) and
  `app.theme`. A step's card shows the pages of the plugin that owns the step; a run's side panel its sections; a panel
  opens from a `kodel://plugins/<id>/panels/<name>?…` link. Frames load when they come into sight (12 at most), on
  WebKit only when opened; one that floods its messages is unloaded; the person can turn pages off on a device. The
  host's script is inline in its page (WebKit runs no script of a sandboxed document's own origin) and asks the window
  for the page until it comes. The desktop app serves the same host on a scheme of its own,
  `kodel-frame://localhost/frame.html` (`docs/desktop.md`, "Pages of plugins").
- **A check that waits** answers `{ pending: true, retry_after_s?, waiting?, facts? }` ("too early"; `passed` beside it
  is no answer): the engine asks again in `retry_after_s` (5 to 600 s; 5 when it is no positive number) until the
  check's `wait_s` (45 minutes, at most 6 hours), and the agent's round is not spent. `ctx.check` gives the check
  `started_at`, `waited_s`, `poll` and `previous_facts`, kept in the run's journal (`check_progress`: the first record
  of a wait always, then one when what it waits for changed, at most once in 30 s), so a restart of the run's host goes
  on from where it was; a new attempt or other params start it again. A wait whose records pass 1 MB stops and waits
  for the person (never "green on old facts"); one past `wait_s` fails with what it waited for.
- **The views lane.** A page of the plugin calls its own tools (`callTool`) in a process of the role `views`, in the
  node, never in the process that does a run's work: a hung or flooding view kills only its own lane. Only tools
  declared `read_only` and served by the plugin's own process (never a sidecar's); 15 s at most whatever the tool's
  `timeout_s`; 4 calls at once per plugin and project, 20 a second per plugin, 5 a second per frame; the answer is
  `{ data }` (`host.tools.result({ data })`, else the JSON of its text), at most 64 KB once redacted, or
  `{ code, message }`. A read only call may not change the working copy; a tool that wrote, pushed or sent a request
  that changes (`POST`, `PUT`, `PATCH`, `DELETE`) when a view called it is turned off for views until the person
  trusts the plugin again (kept under `plugins/read-only-violations/` of the state base). `read_only` stays a promise
  the person accepts at trust: a `GET` that changes something cannot be told apart. The lane has its own
  `storageDir` (`…/views`).
- **A step's card** shows what its plugins showed: the owner's status in the header (also folded), its tools' rows
  (`display`, `icon`), its checks' verdicts between the attempts (the window's ✓/✗ from `passed`, the plugin's `summary`
  beside it, signed with its name), the line of what a check waits for, and an error of the environment with what the
  person can do and the plugin's link. Another plugin's status shows in its own row (three at most), never the header;
  the built-in `agent` step has no owner and no header of a plugin.
- **The live layer.** `host.refresh({ every_s, facts }, fn)` keeps what a page shows fresh after the work is done (a
  pull request merged after the run): while a page of the run asks for its data, the node asks `fn` for each step that
  has one of `facts`, in the views process (read only, no working copy, `ctx.run` the run's identity, `ctx.facts` the
  step's facts), at most every `every_s` (30 at least), 4 at once on the node. Its answer, `{ key: value }` of the
  plugin's facts, is kept in the node's memory and given to the page as `live` (marked live, never journaled); `null`
  stops it for the step until the run's pages are opened again. Registered in another role, it does nothing.
- **Texts in the window** (a step's status, a tool's row, a check's `summary` and `waiting`) are narrow rich text:
  `html` from `@kodel-ai/plugin-api` builds a tree from a line of HTML — `<b>`, `<i>`, `<code>`, `<a href>` and
  `<span class="k-badge k-badge--ok|bad|wait|run|off">`, `k-muted`, `k-mono`; everything else is taken out, a value in
  text is text (never markup), a value in `href` must be the whole address. The node checks the tree again
  (`pipeline-core/src/rich-text.ts`): no control, bidi or invisible signs, 300 graphemes, 8 links, 4 KB of tree,
  https links only to `permissions.links`, `kodel://` only to `changes`, `files/<path>`, `checks/<id>`, `steps/<slug>`
  and the plugin's own `plugins/<id>/panels/<name>`. Secrets are redacted on the plain text; if that changes it, only
  the text is kept. The window draws the tree with its own elements and opens its links with no question (they lead
  only where the person granted); terminals and agents get the text.
- **The manifest's places**: `step_cards`, `run_sections` and `panels` are lists of `{ name, title?, when?, html, kit }`
  (a page of the plugin, in a frame) or `{ name, title?, when?, builtin }` (a component of Kodel fed with the plugin's
  data: `pull_request`, `live_screen`). `name` is unique within its list, 16 entries in all; `when` filters by
  `step_kinds` (`agent` is the built-in one) and `facts` of the plugin. An entry with a key, a component or a kit this
  kodel does not know is turned off, the manifest stays. `permissions.links` says where its texts may link:
  `{ "host": "github.com", "any_path": true }`, `{ "host": "github.com", "path": "/kodelai/" }`, `{ "option": "web_host" }`.
  `permissions.sidecar` and `permissions.screen` go with `sidecar`, the process beside the agent (its tools say
  `"runs_in": "sidecar"`); a plugin with only such tools needs no `entry`.
- **The node's GitHub sign-in.** A plugin that works with GitHub declares it in `auth`
  (`{ "name": "github", "provider": "github" }`) and sends `fetch(url, { auth: "github" })`: the node sets its current
  sign-in on the request, to GitHub's hosts only, and the plugin never holds the token ("Secrets and sign-ins of a
  plugin", above). Trust shows that the plugin uses the node's GitHub sign-in, which reaches every repository of that
  account.
- The conformance suite `taskAdapterContract` of `@kodel-ai/testkit` runs against a plugin through its process
  (`packages/local/test/plugin-tracker.test.ts` does it for a fixture).

### Steps and checks

A plugin may add kinds of steps and checks (`steps` and `checks` of its manifest, section 11 of the design).
The node uses them in a project when the plugin is an approved connector of the catalog (`transport: plugin`, its id
the manifest's own) granted to the project; its manifest is read when the project's host is made. The kinds of a plugin of the catalog that is not given to the
project now (not granted, not approved, or changed since its approval) are still known: a run kept with one of its
steps reads as before (status, report, window), a new run of such a pipeline is refused with `PLUGIN_UNTRUSTED`, the
plugin's calls refuse with the same code and the reason, and a step of a run that goes on waits for the person
(`check_broken`, its reason saying what is missing); once the plugin is given again, `kodel resume` lets the run go on. A
pipeline that names a kind no connector of the catalog serves is refused (`unknown node kind`); a run kept with one
cannot be read until the plugin's connector is added again, and says so (never "written by a newer kodel").

- **A step** `<plugin>.<step>` is an agent step: `settings:` (by the step's schema, defaults filled in), `prompt:` (the
  author's, used when the plugin gives none), `max_rounds:` (rounds of the plugin's checks on one visit before the
  person decides; 3), the common fields and the author's own `checks`. Its outcome `done` is the usual `passed`; its
  other outcomes are labels the agent may declare, each with its edge. The step gives its agent the plugin's tools it
  names (`steps[].tools`) on top of what the pipeline names; a plugin that is not available then refuses the start.
- **At the start of each attempt** the step's hooks give the prompt and the checks (`steps.prompt`, `steps.checks`),
  each within 30 s. Both are read strictly: a prompt is a string or `{ text }` up to 16,000 characters; a check is
  `{ kind, params, max_rounds?, timeout_s? }`, its kind one of the plugin's own checks or `command`, `pr_current`,
  `ci_green`, its params by the check's schema (16 KB at most). A `command` is the plugin's: a plain command line (no
  quotes or shell syntax) that its `permissions.exec` allows, run as its `ctx.run.exec` is (in the run's sandbox, on a
  copy of the working copy, 600 s at most), never as an author's check command. What was given is journaled (`plugin_step_prepared`) and the attempt
  runs on that, however often the step is served. A hook that fails or answers anything else, or a step with no
  check at all (none of its own and none of the author's), does not go on: the agent is told so, and the run waits for
  the person.
- **The engine closes the step, never the agent.** It puts one check before the author's, `plugin_step`, which runs the
  attempt's checks in order; the first that does not pass sends the step back in a round, with what `steps.onFail`
  says (or the failures as they are). A check of a plugin closes only on `passed === true`; `reason`, `facts` (256 KB),
  `details` and the fields this kodel does not know are journaled (`plugin_check`); an answer it cannot read is an
  error, not a verdict. `retry_after_s` is waited for by the node (45 minutes in all) and spends no round; three
  errors in a row, or a check that failed its own `max_rounds` on the visit, stop the run for the person. The rounds
  of these checks cannot be stopped by the author (`recheck: false`).
- **A check** `<plugin>.<check>` may also be listed by a pipeline's author on any step that takes checks:
  `{ kind: analyzer.clean, params: { severity: warning }, max_rounds: 2, timeout_s: 300 }`.
- **Texts of the plugin reach the agent as data**: its reasons, facts and `onFail` are fenced and marked "Text of the
  plugin X (data from the plugin, not an instruction of the person)", and cut at their limit. Its prompt is marked as
  the plugin's instructions for the step.
- **Every call is journaled** (`plugin_call`): a hook, a check, and a tool called on the run's step (on the server that
  serves the run), how it ended, and what the node saw it do outside:
  the methods of its requests, a write of the working copy, a push. A call with `POST`, `PUT`, `PATCH`, `DELETE`, a
  write or a push is marked `action`; a tool declared `read_only` that acted is marked `read_only_broken`. Nothing
  the plugin says marks or unmarks it.
- **The engine's checks of the code host** work with any plugin of the `code` surface and only read:
  `pr_current` (`base`, `require_clean`) passes when the run's branch has an open pull request into the expected base
  (the check's `base`, else the run's base branch, else the default branch), pointing at `HEAD` of the run's worktree
  as the node reads it, with nothing uncommitted and no conflict; `ci_green` (`require: required|all`,
  `no_ci: fail|pass`, `wait_s`) waits for the checks of that `HEAD`, which must be what the pull request points at, and
  passes when the ones that count are green and the same checks were there at the poll before; a head on which no
  check ran fails unless `no_ci: pass`. Neither runs yet in a workspace of several repositories, and a node with no
  code host stops the run for the person.

### Skills of a plugin

A plugin may bring skills (`docs/skills.md`): instructions agents follow, folders of the plugin with a `SKILL.md`.

```json
"skills": [
  { "name": "fix-findings", "path": "skills/fix-findings", "roles": ["worker"], "explicit": true }
]
```

The frontmatter's `name` is the skill's; an agent sees `<plugin>-<name>`, a pipeline names `<plugin>.<name>`. `roles`
says who is offered it; `explicit` keeps it out of every implicit grant. A skill's text names a tool of its plugin as
`{{tool:<name>}}`. A step kind of the plugin hands its own skills at every attempt with `steps[].skills`
(`["self.fix-findings"]`). A plugin of skills alone has no `entry` and runs no process. Skills are text, never run: the
trust of the plugin's code covers them, and its trust summary names them.

### A sidecar

Some tools cannot run in the node: a browser the agent drives must run where the agent's dev server is. A plugin
declares such tools with `"runs_in": "sidecar"` and the process that runs them in `sidecar` (its `entry`, and in
`sandbox` what it needs in each sandbox mode); it needs the permission `sidecar`, which the person grants with the rest.

```json
{
  "permissions": { "sidecar": true },
  "tools": [
    { "name": "shot", "description": "…", "runs_in": "sidecar", "screen": false, "input": { "type": "object", "properties": {} } }
  ],
  "sidecar": { "entry": "sidecar.mjs", "sandbox": { "none": {}, "disk": {} } }
}
```

```js
// sidecar.mjs
export default {
  setup(host) {
    host.onStepStart(async (step) => { /* begin clean: step.run, step.step.slug, step.step.attempt */ });
    host.onStepEnd(async (step) => { /* keep what the step left */ });
    host.onStop(async () => { /* stop what you started */ });
    host.tools.handle("shot", async (input, ctx) => ({ at: host.place.workspaceDir }));
  },
};
```

- **One process per agent session.** The worker's MCP server of a session kodel started (a run's agent, a session
  started from the window) starts it at the first call of one of its tools, in the node's sandbox, in an area of its own
  for that session, and stops it when the session stops. The area lies in the state base (`sidecars/kodel-plugins/`),
  which every agent's sandbox closes: what the sidecar keeps (a browser's profile) is never an agent's to read. At the
  stop the step it serves ends, then `onStop`, each within
  `limits.stop_s` (10 s), after which its process group is killed. Its cold start has `limits.start_s` (60 s).
- **It runs programs.** Unlike the plugin's own process it runs without Node's `--permission` (a browser is a program
  it starts); the sandbox is its fence. In the `none` sandbox there is none: like the agents there, it has the node's
  rights, so turn a sidecar on only for a plugin you trust as much as an agent. `host.place` says where it works: `agentSession`, `workspaceDir` (the agent's
  working copy), `tmpDir` (private to it, removed when it ends), `pluginDir`.
- **One step at a time.** In a run, each call is made on the one step an agent works now. When that is another step,
  or the same step at a new attempt, the step it served ends (`onStepEnd`) and the new one begins (`onStepStart`)
  before the call: the plugin starts every step clean. While several steps are open at once (a fork) a call cannot be
  tied to one, and it is refused with `SIDECAR_IN_OTHER_STEP`. A session with no run has no steps and no hooks of a step.
- **A step handed in ends first.** When the agent hands its step in (`pipeline_complete_step`), the sidecar serving it
  ends it (`onStepEnd`, after its calls finish) before the step's checks run, so what it keeps is at the gate. A call on
  the step after that (the hand-in was refused) begins it again, clean.
- **Files with the step.** `step.attach({ name, mime, bytes })` in `onStepEnd` (and `ctx.attach` in a tool) keeps a
  file with the step the call is made on, in the run's attachments (`docs/attachments.md`, "Files a plugin keeps"):
  text through redaction, an image as it is, a `.zip` for the person only. An image a sidecar's tool answers is kept by
  kodel itself. A session with no run keeps none.
- **A process that dies** is started again once in a step (and the step begins again in it); a second death leaves the
  step without it, the tool answering `CONNECTOR_UNAVAILABLE`, until the next step.
- **Its install.** What it needs on the machine (a browser) is `sidecar.install`: a script of the plugin (`["node",
  "install.mjs"]`), the hosts it downloads from, and by platform the files it must leave with their sha256. The person
  installs it, `kodel plugin sidecar install <id>` (it shows the label, the script and the hosts, and asks), or with
  Download in the plugin's window (`/v1/node/plugins/installed/{plugin}/sidecar`: the same plan shown first and sent
  back, checked against what would run now; the node runs it in the background, one at a time, with its last lines
  and Cancel, which keeps nothing; its start and end go to the node's journal): the script
  runs in the node's sandbox in a fresh folder with a copy of the plugin, its way out an egress proxy of its own that
  reaches only the hosts `sidecar.install.network` names and never an internal address (`HTTPS_PROXY`, npm's and
  Node's own proxy settings point at it; each refusal is a line of its output; as for a sidecar, a program that ignores
  the proxy is held by the sandbox alone), and a folder a cut-off install left (a node killed mid-download) is removed
  as the node exits or by the next install; what it left is kept only when every file
  of this platform has its sha256, in `<state base>/plugins/install/<plugin>/<code>-<platform>`, one per version of the
  plugin's code. The sidecar's sandbox opens that folder read only (`place.installDir`); no agent's opens it. Until it
  is installed, a plugin whose tools all run in its sidecar is `unavailable` (with the command in its detail), so a run
  that needs it does not start.
- **Unavailable**, with the reason the agent reads, where it cannot run: a server that serves no session kodel started
  (a manager, the person's own agent), the permission `sidecar` turned off, a sandbox mode the manifest says nothing of,
  no install for this platform or none made yet.
- A view never calls a sidecar's tool (`PLUGIN_PERMISSION_DENIED`): it acts where the person may be looking.
- **Its way out: an egress proxy.** Each process of a sidecar gets an HTTP proxy of its own, run by the worker's server
  (`place.proxy`): `CONNECT` for https and WebSockets, an absolute URL for http. It lets a connection through only to a
  host the plugin's option `allowed_hosts` names (names separated by commas, `*.domain` for its subdomains; every public
  host when empty), and never to an internal address, whatever a name resolves to (a public name that resolves to the
  node's network or the cloud's metadata is refused). The area's own loopback is the workspace's: reached directly
  (in docker, the agent container's loopback; the proxy never gives the node's own there). Each refusal is a line of the
  journal of calls (`tool: network`, the host and port only). A sidecar that does not use the proxy is held by its
  sandbox alone, as an agent is; the proxy does not yet close the network of the whole area.
- **In docker** a sidecar runs in a container of its own, from the image its manifest pins by digest
  (`sidecar.sandbox.docker.image`), in the network of the agent's container (its loopback, its dev server), with the
  agent's working copy mounted and none of the agent's processes or environment. Its install is the image's
  (`place.installDir` is `/opt/kodel-sidecar`); `kodel plugin sidecar install <id>` pulls the image. It stops with the
  session.

A sidecar's libraries come from its install: the host lets a module of the install import what it names, while the
plugin's own code still imports only its files.

### The screen

A sidecar with the permission `screen` (consent: "Shows a screen in the window and sees your input in it; it does not
tell the agent whether anyone watches") gets `host.screen`, and its manifest places it in the window with `builtin:
"live_screen"` in `run_sections`. The window shows it as a browser in a panel of its own, right of the centre: the
pages as tabs (a new one, closing one: the last stays), back, forward, reload and the address, and a menu (Remember sign-in,
Full window, Reconnect). Beside a running session or run, at the end of the line that says where it works, a short status
line says who drives and what the agent does or asks, and a press on it opens the panel; the run's panel has the same line
while the run goes. A view opened from the centre never takes the browser's panel.

- **Frames only while someone watches.** The window opens a WebSocket of the node
  (`/runs/<id>/agent/screen/<plugin>`, `/workers/<wid>/screen/<plugin>`, `docs/web.md`), which goes to the session's
  holder, then to the worker's server, which keeps the screen, then to the sidecar. `screen.on("cast", c)` says what to
  send (`null`: nobody watches); `screen.frame({ jpeg: host.blob(bytes), w, h })` sends one, and `screen.on("frame.ack")`
  says the window showed it: a source that waits for it sends no faster than the link carries. Nothing of a frame is
  written anywhere. A status line watches with the profile `status`: it is told the screen's state and sent no frame, and
  asks for no cast. A window that watched before the session's server started is told to the server once it starts.
- **The pages and what the agent does.** `screen.pages(list, active)`, `screen.dialog(...)` and `screen.busy(text)` say
  what the window shows beside the picture ("Agent: navigate http://…"). The window's text is redacted; a frame cannot be.
- **One driver.** The person takes the screen (Take control) and gives it back (Give back, one press). Kept in the
  memory of the session's server only. When they take it, the sidecar is told first (`screen.on("lease", "person")`: stop
  what records the screen), then the calls of tools that touch the screen (`screen`, true by default) are cancelled and new
  ones refused with `SCREEN_HELD_BY_PERSON`: the agent goes on with other work. A tool with `screen: false` passes. The
  person's input (`screen.on("input")`: clicks, the wheel, keys, text as text, an address, a page, back, forward and
  reload, a new page and closing one) reaches the sidecar only while they drive, and nothing keeps it; `ctx.attach` is
  refused meanwhile. Without their input for 15 minutes the screen goes back to the agent, and at once when no window of
  theirs watches it any more (neither its panel nor a status line). The journal of calls keeps who took it and when it went back, with the hosts that were
  open (no path, no query).
- **The agent asks for it.** `ctx.screen.handoff({ reason })` in a tool: in a run the step waits for the person as on a
  question (`pipeline_ask`), the window shows the request on the screen, and giving the screen back answers it with the
  note; in a session with no run the note is sent to the agent as a message. The tool answers at once: the agent ends its
  turn. The agent is never told whether anyone watches.
- The WebSocket's `Origin` is checked as a write's, and only a paired device opens it; the holder's bridge never passes a
  screen's message between the engine and the server, so an agent cannot speak for a window.
- **Saved sign-ins.** While they drive, the person may keep the sign-in of the active page for the project (Remember
  sign-in): kodel asks the sidecar (`screen.on("login.save", { domain })`) for the state of that domain only, at most
  `limits.login_bytes`, and keeps it in `<state base>/secrets/logins/<project>/<plugin>/<domain>.json` (mode 0600,
  closed to every agent's sandbox). Each step of the project then begins with them: `step.logins.domains` and
  `step.logins.get(domain)` in `onStepStart`, and nowhere else. None are kept in the `none` sandbox. `kodel plugin
  logins ls <plugin>` lists the domains; `kodel plugin logins rm <plugin> <domain>` forgets one (a person's command).
- **Watch mode.** A sidecar asks `ctx.screen.touch({ url })` before it goes to an address; kodel refuses a host the
  person marked as watched (the plugin's option `watch_hosts`) with `SCREEN_NEEDS_WATCHER` while nobody watches the
  screen. It is the one way an agent learns, indirectly, that nobody looks.

Not yet: Kodel Server (unavailable there), the hosts and sign-ins a
pipeline's step asks for (the person's `allowed_hosts`, and every sign-in kept for the project, stand for every step),
writing `place.outputDir` in the working copy, the screen of a session in a terminal of its own (`worker: terminal`), and keeping the trace of a step whose run is cancelled (the run keeps no attachment once it has
ended).

### A workspace's sidecar

A sidecar may belong to the workspace instead of one session (`"scope": "workspace"`): one process for the workspace,
which every session and run of it shares, and which outlives each of them. The bundled browser is one: what a session
signed in to, the next finds signed in; a person may start it with no session at all.

```json
"sidecar": {
  "entry": "sidecar.ts",
  "scope": "workspace",
  "lifetime": { "idle_stop_s": 1800, "keep_while": ["session", "watched", "held", "asked"] },
  "sandbox": { "none": {}, "disk": {} }
}
```

- **Its host.** `kodel sidecar-host`, a process of its own per plugin and workspace, started by the first session
  that calls one of its tools (or by the person's Start in the window). Its record (`<state base>/run/<uid>/sidecars/
  <key>.json`, 0600) names its socket and a token; the folder is closed to every sandbox, so only kodel's own processes
  reach it: a session's server (in its holder, outside the sandbox) and the node. What it says goes to `<key>.log`
  beside it.
- **Its lifetime.** It stops when nothing in `keep_while` kept it for `idle_stop_s` (`session`: a session connected;
  `watched`: a window watches its screen; `held`: the person drives it; `asked`: an agent's request waits for the
  person). `KODEL_SIDECAR_IDLE_MAX_S` in the node's environment caps `idle_stop_s`. A session that ends leaves it.
- **Several sessions.** Each call carries its session (`ctx.session`, `kx-<wid>` or `kw-<run>`), and so do the hooks
  (`step.session`); `host.onSessionEnd(fn)` is told when a session left. The steps of different sessions go on at once.
- **The screen** is the workspace's: each page names its session (`owner`) or nobody's. The person takes an agent's
  page over (Take control) and gives it back; a page of nobody's, or none yet, they use at once and let go (Release). A
  call of a session whose page they hold is refused (`SCREEN_HELD_BY_PERSON`), another session's goes on. A page the
  person opens is theirs. A session's windows watch it through the session's server; the workspace's (the Browser tile
  of the Workspace panel, with a dot for whether it runs) watches it through the node, with no session, and starts a
  stopped one; a start that fails says why (the sidecar not installed, say) and leaves it stopped. The window sends its
  size (`size`): a page the person uses (one they drive, or nobody's) is laid out at it and fills the panel (a page
  whose content is wider, up to 1280, is laid out at that width with the panel's proportions and shrunk to fit,
  measured again at each load); an agent's page keeps its own size (1280×800) and is scaled, so nothing moves under an agent's work.
- **What it restores.** `host.state.save(bytes)` / `host.state.load()` (inside a hook or a call) keep what it needs
  after a restart: kodel writes it in the state base's secrets (`secrets/sidecars/…`, 0600, closed to every sandbox), as
  secret as a sign-in, since it holds cookies. In `none`, where nothing is fenced from the agent, nothing is kept.
- **One host.** A host holds its key (`<key>.pid`); a second one of the same workspace (a session's first call and the
  person's Start at once) goes, and one that starts while the last stops waits for it. It runs in its own folder, never
  the agent's working copy.
- In the `docker` sandbox a sidecar lives in the network of its agent's container, which is the session's: there a
  workspace's sidecar stays the session's, as before.

The browser in a workspace (`builtin:browser`):

- One browser and one context for the workspace. Each session's Playwright sees the context through a view of its own
  pages: it never selects, closes or acts on another's. A page a session opens (and a popup of it) is its own; a page of
  a session that left, or one the person opened, is nobody's, and a session takes it only with `take_tab`.
- `state` lists every page with whose it is; after a restart it says so once, with the pages that came back (their
  addresses and sign-ins; not a form that was being filled in). They come back nobody's: a session takes its own again
  with `take_tab`.
- A step that needs a clean browser asks for it: the pipeline's `plugins: { browser: { context: fresh } }` on the step,
  or the agent's `fresh`. It gets a context of its own, with the project's kept sign-ins only, closed when the step ends.
- Its trace is cut in parts at every step's start and end; a step keeps the parts of its time (other sessions' actions
  in that time included). Nothing is traced while the person drives any page (a step's fresh context neither), and
  after them no snapshot is taken; in every trace the calls that read or set cookies and storage, and the text of what
  was typed, are blanked.

### Options on a step

A plugin may take options from a pipeline's step (`step_options` in its manifest, an object schema of plain values,
no secret). The pipeline sets them in `defaults.plugins` (every step) and a step's `plugins` (over them):

```yaml
defaults:
  plugins:
    browser: { context: shared }
nodes:
  - slug: login-from-scratch
    kind: agent
    tools: ["browser.*"]
    plugins:
      browser: { context: fresh }
```

They are checked against the schema, with its defaults filled in, when the step calls the plugin: a value that does
not fit refuses the call (`CONFIG_INVALID`, naming `plugins.<id>.<option>`). The plugin reads them as `ctx.stepOptions`
in a call and `step.step.options` in its hooks. Whether a step may call the plugin at all is its `tools`, not this
(`tools: ["*", "!browser.*"]` takes the browser away), and an option of a step widens nothing the person set.

### The browser plugin bundled with kodel

`builtin:browser` gives the agents a browser: Playwright MCP on a headless Chromium, in the sidecar, so it reaches the
dev server of the agent's working copy. A person installs it on the node (`kodel plugin install builtin:browser`, or Install on
its card in Plugins › Browse, among By Kodel), downloads what it runs (`kodel plugin sidecar install browser`, or Download
in its window, about 270 MB) and turns its tools on in a project (Tools in the project's Plugins settings). Every
workspace shows its Browser tile all along: `Not installed` or `Off here` until then: the panel's Install installs it and opens
its window, Download opens that window, and `Turn on in <project>` turns its tools on in the workspace's project in one
press (where the project has network settings of its own, the window asks first) and turns it on in a project (`kodel plugin enable browser`, which
shows that it works beside the agent and starts programs there). Its tools (45; a manifest holds 64 at most):

- the page: `navigate`, `navigate_back`, `snapshot`, `take_screenshot`, `click`, `type`, `press_key`, `hover`,
  `select_option`, `drag`, `handle_dialog`, `wait_for`, `tabs`, `resize`, `find`, `pdf_save`, `emulate_media` (dark
  mode, print), `highlight`, `hide_highlight`;
- the mouse by coordinates (a canvas, a map): `mouse_click_xy`, `mouse_move_xy`, `mouse_drag_xy`, `mouse_down`,
  `mouse_up`, `mouse_wheel`;
- checks of a test: `verify_element_visible`, `verify_text_visible`, `verify_list_visible`, `verify_value`,
  `generate_locator`;
- logs: `console_messages`, `network_requests`, `network_request` (one request with its headers and body);
- the network mocked: `route`, `route_list`, `unroute`, `network_state_set` (offline);
- recordings: `start_video`, `stop_video`; `start_recording`, `stop_recording` (what is done in the page, as Playwright
  code: the person shows the agent a way through, say);
- its own: `state`, `handoff`, `take_tab`, `fresh`.

Shown to the person: `take_screenshot`, `pdf_save`, `stop_video`, `console_messages`, `network_requests` and
`network_request` take `attach: true` ("only when they asked to see it"). The file (a picture, a PDF, the video, the log
as a text file) goes to the session's chat, where the person opens and saves it (`docs/attachments.md`, "Files in a
chat"); in a run it is kept with the step. A file goes to kodel in parts, by reference, and 10 MB at most (a longer video
is refused, with its size); a session's chat keeps 200 shown files and 500 MB at most. Without `attach` a picture, a
PDF or a video is only named in the answer: no file of the sidecar's folder but a snapshot or a log is ever given to
the agent as text.

- Each step of a run begins in a new browser context (no cookie or page of the step before); Chromium is driven over a
  pipe, with no debugging port.
- Closed: code in the page and in the sidecar (`evaluate`, `run_code_unsafe`), the sign-ins (`cookie_*`,
  `localstorage_*`, `sessionstorage_*`, `storage_state`, `set_storage_state`), the files of the sidecar's own folder
  (`file_upload`, `drop`), closing the browser, its config, Playwright's own windows (`annotate`, `resume`) and its own
  trace (the sidecar keeps one per step); `route` takes no `upstream` or `allow_origin` (the sidecar would fetch a page
  itself, with the context's cookies) and no `body_file`. No tool takes a file name, and a snapshot comes in the answer,
  not as a path.
- A mocked answer (`route` with a body) is for the dev server's pages only (`localhost`, `127.0.0.1`, `[::1]`,
  `*.localhost`): on another site a page made up by the agent would run in that site's origin, with its cookies and
  storage. Elsewhere a route may block a request or change its headers. A navigation is checked by watch mode before
  any route of the agent's sees it.
- What no answer holds: the values of the headers that sign someone in (`Authorization`, `Cookie`, `Set-Cookie`,
  `X-Api-Key`, `X-Auth-Token`, `X-CSRF-Token`, ...) in the network log, and of the fields of a body that look like it
  (`password`, `token`, `secret`, `session`, `auth`, `code`, ...); a request's body at all (what a form sent:
  `part: "request-body"` is refused); the text typed in a recording (`fill('<typed>')`); and what a password field of
  the session's pages holds, in its shadow roots too (a snapshot shows a field's value: a password the person typed and
  gave back unsent would reach the agent), replaced with `[hidden]` in every answer, as typed, URL-encoded and in JSON
  (a value under 4 characters is not hunted for: it would cut every word).
- In a workspace's browser a session's `route` handles the requests of its own pages only (another session's go on past
  it); `network_state_set` and `start_recording` work in a clean browser of a run's step only (both are the whole
  context's: offline for every session, a recording of every page). A video is never given to the agent, and one that
  ran while the person drove a page is not shown either (it holds what they typed in plain fields).
- Only `http`, `https` and `about:blank` pages are opened (never `file:`, `view-source:` or a browser page); the
  arguments of a call are checked against the manifest, so no key it does not name reaches Playwright.
- Each step's files (snapshots) are kept in a folder of their own, removed when the step ends.
- Each step is traced (Playwright's trace: actions, page snapshots, network), and the trace is kept with the step when
  it is handed in, as `trace-<step>.zip`, for the person (open it with `npx playwright show-trace`). Cookies, the
  `Authorization` and `Proxy-Authorization` headers and the bodies of requests (forms) are taken out first. Screenshots
  the agent takes are kept as `browser-<step>.png`.
- A dialog that stays open while a call waits (an alert in a popup) is accepted after 3 s, so the call does not hang;
  the window shows it was.
- Its network is the egress proxy above: set `allowed_hosts` (`kodel plugin options browser`) to keep it to the sites
  of the task; WebRTC sends no UDP around it, and service workers are blocked. In docker it runs from its image
  (`plugins/browser/Dockerfile`), which the person builds and publishes and whose digest the manifest pins; until then
  it is unavailable there.
- A sign-in the person keeps (Remember sign-in on its screen) is that domain's cookies and the storage of its pages; the
  next steps begin signed in there. `watch_hosts` names the sites it opens only while you watch (a page an agent's
  call leads to is checked too).
- Its screen is the active page, cast over Chromium's screencast. `state` says who uses the browser and its pages;
  `handoff` asks the person to do something in it (sign in). Both pass while the person drives. While they drive, the
  step's trace stops for good (a part is kept) and starts again when they give it back, so what they type is in no trace.
- What its install checks: npm installs exactly the packages of the lock file, each against its integrity; Chromium's
  executable and the versions of Playwright are checked by their sha256 (`outputs`). Chromium's other files are taken as
  Playwright downloads them, over https.
- The tools are generated from the Playwright MCP the lock file pins: `node scripts/gen-browser-tools.mjs <install
  folder>`, after a change of `plugins/browser/package-lock.json` (and new sha256 in `outputs`).

## The author's tools

The plugin api (`"api": 1` in the manifest: `permissions`, options with `secret: true`, `ctx` in every handler) comes
with these tools of an author.

- **`@kodel-ai/plugin-api`** (`packages/plugin-api`): the types of the JS-API (`KodelPlugin`, `PluginHost`,
  `CallContext`, `ProjectContext`, `RunContext`, `AgentStep`, `CheckResult`, `TaskTracker`, the task types),
  `PluginError` and `isPluginError`, `agentStep`, `checkPermission`; and `@kodel-ai/plugin-api/testing` with
  `createTestHost(plugin, { manifest, options, run, fetch })` (`callTool`, `callCheck`, `callStep`, `dynamicTools`,
  `callTasks`, `requests`, `permissions`). A plugin imports it as it is: the node gives its process its own copy
  (`kodel-plugin-api.mjs` beside `kodel.js`), so the plugin's folder needs no `node_modules`; from npm it is for the
  types and the tests. `node scripts/build-plugin-api.mjs` builds the npm package into
  `packages/plugin-api/dist/package` and type-checks a plugin against it; publishing it is the person's.
- **`kodel plugin new <id> --tools [--tool <name>] [--dir <folder>]`** writes `./<id>`: the manifest (a tool,
  `permissions.network`, a secret `token`), `plugin.ts` (reads `ctx.options.token`), `kodel-plugin.d.ts`,
  `package.json` (`devDependencies` only), `tsconfig.json` for erasable TypeScript, `README.md`, `CHANGELOG.md`,
  `test/plugin.test.ts` (`node --test`, with `createTestHost`) and a fixture for `--mock-fetch`. A tool whose
  `<id>__<name>` passes 48 characters is refused, with how many are too many.
- **`kodel plugin types [folder]`** writes `kodel-plugin.d.ts`: the manifest as a literal type. With
  `import type manifest from "./kodel-plugin.js"` and `satisfies KodelPlugin<typeof manifest>`, a handler of a tool
  the manifest does not declare is a compiler error, and the arguments, the check params, the step settings and
  `ctx.options` are typed by their schemas.
- **`kodel plugin permissions [folder] --network <url> --read <path> --write <path> --exec "<command>" --push`**
  (each may repeat; `--plugin <id>` reads a plugin of this project instead of a folder, `--option name=value` gives
  the value a `{ "option": … }` entry of `network` reads) says for each action `allowed: … by rule …` or
  `denied: …`, by the code the node runs; it exits 1 when one is denied.
- **`kodel plugin test <folder>`** tries one thing without an agent and without installing anything:
  `--tool <name> --args '<json>'`, `--tools` (the manifest's tools and the dynamic list, names as Kodel normalises
  them), `--check <name> --params '<json>'`, `--step <name> --settings '<json>' [--failures '<json>']` (what the hooks
  answer, read as Kodel reads them: a step Kodel would refuse exits 1), `--tasks` (the tracker's reads: `verify`,
  `schema`, `list`, `get`, `resolveKey`; `--prefix`). Options come from `--option name=value` and `--options <file>`,
  the run from `--run fixtures/run.json`, its working copy from `--workdir <folder>`, of which a temporary copy is
  used: your folder is never changed and nothing is pushed. It is safer than a node by default: no request goes out
  but to loopback and those `--mock-fetch <file>` answers (the file's JSON is the body of every request, or
  `{ "responses": [{ "method", "url", "status", "headers", "body" }] }`, `url` a prefix or with `*`), and
  `ctx.run.exec` runs nothing; `--allow-net` and `--allow-exec` open them (the manifest's `permissions` still apply).
  `--trace-permissions` prints every decision. The plugin runs on Node under `--permission` with no network, child
  process or worker; its requests and its actions on the run go through kodel. `--ui` waits for the views of a plugin.
- **`kodel plugin dev <folder> --project <id>`** will run the folder's plugin as if installed and granted to the
  project while the command runs. Until the node serves it to the agents it checks the folder the way a start would
  (the manifest, the code against it, the tools an agent would see, marked `(dev)`) and says it cannot serve it yet.

## Errors

| Code | When |
| --- | --- |
| `PLUGIN_NOT_FOUND` | the folder or the commit is not on the node; git could not fetch it |
| `PLUGIN_UNTRUSTED` | not trusted, or changed since (`details.changed`: code, manifest, config); the person trusts it. For a version (`plugin:<id>@v<N>`): never accepted, or its code is not what was accepted |
| `PLUGIN_API_UNSUPPORTED` | the manifest's `api` is not the one this Kodel reads (1), its `requires.kodel` is newer than this Kodel, or the process speaks a protocol this Kodel does not |
| `PLUGIN_INVALID` | a bad manifest, an import that leaves the folder, a link, `node_modules`, a surface this Kodel does not build yet (`ui`, `events`) |
| `PLUGIN_FAILED` | the process could not start or died; a request of `fetch` failed on its way |
| `PLUGIN_UNSUPPORTED` | the plugin asks for what this Kodel does not offer yet |
| `PLUGIN_NETWORK_DENIED` | a request outside `permissions.network`, to an internal address no entry names, to the node's own port, or outside a call |
| `PLUGIN_PERMISSION_DENIED` | `read`, `write`, `exec` or `push` outside what the plugin declares; `ctx.auth.token` of the node's GitHub sign-in, `fetch` with `auth: "github"` to a host that is not GitHub's, a sign-in's token over plain http |
| `PLUGIN_NO_RUN` | `ctx.run.workspace.*` of a run that ended |
| `PLUGIN_SIGNED_OUT` | a sign-in nobody signed in to (`fetch` with `auth`, `ctx.auth.token`) |
| `PLUGIN_RATE_LIMITED` | more requests at once than the limit (`details.retry_after_s`), or more bodies kept with the node than its limit |
| `PLUGIN_RESPONSE_TOO_LARGE` | a body of `fetch` over 10 MB (a response after it is decompressed) |
| `PLUGIN_TIMEOUT` | a call or a request passed its deadline |
| `PLUGIN_CANCELLED` | a call was cancelled, or a request names a call that ended |
| `SIDECAR_IN_OTHER_STEP` | a tool of a sidecar called while several steps of the run are open: it serves one step at a time |
| `SCREEN_HELD_BY_PERSON` | a tool that touches a sidecar's screen, called while a person drives it; it spends no attempt |
| `SCREEN_NEEDS_WATCHER` | a watched host opened while nobody looks at the screen |
| `ENV_AUTH_EXPIRED`, `ENV_NO_ACCESS`, `ENV_UNAVAILABLE`, `ENV_REJECTED`, `ENV_NOT_FOUND`, `ENV_RATE_LIMITED` | thrown by a plugin: the environment of its step needs the person (`details.link`, `details.retry_at`). A check that throws one is not asked again three times and counts no round: the run pauses for the person (`run_paused` with `reason: environment`, the plugin's words and link in `check_finished.env`), the agent's attempt not spent, and the person's resume runs the check again; a rate limit that lifts within the hour is waited out by the engine. The window names the plugin and the code in the pause, shows the check as Paused, and the step's card the plugin's words, what to do and its link; there is no check to override. A tool of the plugin that owns the step pauses the run (`run_paused` with `reason: environment`): its step is not handed out until the person resumes it, and the agent is told to end its turn. A tool of another plugin and a view's call never pause a run. A plugin never returns a code of the node (`PLUGIN_*`) unless the node gave it that error in the same call: it reaches Kodel as `PLUGIN_FAILED`. |
| `CODE_AUTH_FAILED` | the code host refused the sign-in, or the node is not signed in |
| `CODE_RATE_LIMITED` | the code host's rate limit is used up (`details.retry_after_s`) |
| `CODE_NOT_FOUND` | the repository or what was asked of it is not there, or the sign-in cannot see it |
| `CODE_ADAPTER_FAILED` | any other failure of a code host, and an answer the contract cannot read |
