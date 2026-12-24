# Attachments: files a run keeps besides the project's (T-45)

A step can keep a file with the run instead of in the project: a plan, notes, a screenshot. The file
lives in the run's own folder (`<runs>/<run id>/attachments/`), so nothing appears in the working tree,
and it is shown to the person at a gate as a group of its own beside the changed files. Every write is
a new version; the history of a name can be listed, read and stepped through.

The local host keeps attachments. A host that keeps none offers neither the tools nor the check kind.

## The tools

| tool | does |
| --- | --- |
| `pipeline_attachment_write` | keeps a version: text given in `content`, or a file the engine reads from the run's working directory (`path`); only for an open agent step, with its `node_slug` and `attempt` |
| `pipeline_attachment_read` | one version (the latest, or `version`): a text in `content`, marked as data an agent wrote; for an image the facts only, never its bytes |
| `pipeline_attachment_list` | the latest version of each name; with `name`, every version of it (number, step, attempt, time, bytes, lines, hash) |

On a server started with a role (`docs/mcp-roles.md`) the worker has all three; the manager has the two that
read, and `manager_gate_changes` lists a run's attachments with the fingerprint an approval is held against.

`path` is the only way for an image: the bytes of a screenshot sent through the model as text would cost
tens of thousands of tokens and invite corrupted bytes.

The same in a terminal, read-only: `kodel attachment ls <run> [name]` and
`kodel attachment show <run> <name> [--version n]` (also `kodel attachments ...`). For an image a person at
a terminal is told the path of the stored file; a command the engine or an agent runs (`KODEL_ENGINE`) gets
the facts only, since the path is a run file.

## Names, types and limits

A name is 1 to 64 characters of `a-z`, `0-9`, `.`, `_` and `-`, starting with a letter or a digit, with one
of the extensions below and not a name Windows keeps for a device (`con.md`, `nul.txt`). A name that a
redaction rule of the project matches is refused: it goes into the journal and into a file name.

The type is the host's finding, never the agent's word: the extension says what the name is stored as, and
the bytes must agree.

| type | extensions | must be |
| --- | --- | --- |
| text | `.md` `.txt` `.json` `.yaml` `.yml` `.csv` `.log` | valid UTF-8 without a NUL byte |
| image | `.png` `.jpg` `.jpeg` `.gif` `.webp` | bytes that begin as that image type does |
| file | `.zip` | a zip archive; kept only by a plugin, for the person (below) |

PDF and every other type are refused.

| limit | value |
| --- | --- |
| one text version, as stored | 256 KB |
| one image | 2 MB |
| one file | 24 MB |
| names in a run | 20 |
| versions in a run, over all names | 200 |
| bytes stored in a run | 64 MB |

The limits are never reset, and a refused write spends none of them. A project that tracks `.kodel/runs`
in git commits these files with the rest of the run.

## Versions

Each accepted write is the next version of its name, with one journal record
(`attachment_written`: `node`, `attempt`, `name`, `version`, `ref`, `type`, `bytes`, `lines`, `sha256`,
`scanned`, `claim`) and no content in it. The stored file is named by the sha256 of its bytes.

Writing the bytes of the latest version again is a no-op only when that version verifies, was written
by the same step in the same visit, and stands to the step's claim as this write does (a version written
without the token of the worker that holds the step does not count for the check, so the holder's write
of the same bytes with its token is a new version). Otherwise it is a new version that points to the same stored file: a
step entered again, another step, and a rewrite after the file was changed outside kodel each get their
own record. A record's file is never replaced.

## What is trusted

- **Agent input is untrusted.** The file an agent names by `path` is opened once and judged on that
  handle: it must be a regular file with one link, inside the run's working directory, not under `.git/` or
  `.kodel/` (compared by the identity of the folders, so the case of the letters does not matter), within
  the size cap, and the path must still name the file that was opened. A link, a hard link, a FIFO and a file
  swapped between the open and the check are refused. Windows has no `O_NOFOLLOW`; there the comparison of
  identities alone guards. Two limits of this check:
  - The path is opened before it is known to be inside the working directory (the check is made on the
    handle), so the wording of a refusal can tell an agent whether a path outside exists and what kind of
    file it is ("there is no such file", "not a regular file", "not a file inside the run's working
    directory"). Nothing of such a file is read or stored.
  - Only `.git` and `.kodel` directly under the run's working directory are closed. A `.git` or `.kodel`
    folder deeper in the tree (a nested repository, a vendored project) is an ordinary folder here.
- **A read trusts the journal, not the folder.** A version is a record whose stored file hashes to the
  recorded `sha256`. A file with no record is not an attachment; a missing or changed file is said to be
  so and has no content and no path. What a crash or a refused write left is removed at the next write:
  a temporary file, and a stored file whose hash no line of the journal names. The journal is looked at
  as text for this, so the file of a record this kodel does not read (a newer build's) is never taken
  away, and a file that is not of the store's making is left alone.
- **Redaction.** Text is redacted before it is hashed and stored, like everything else that reaches the
  history. The agent's own log and the tool-call previews also hold the first 500 redacted characters of a
  written text, outside the 64 MB bound.

### The exception to "redact at every write path": images

An image cannot be redacted. A scan of its bytes would find nothing in compressed pixels and would only
look like protection, so PNG, JPEG, GIF and WebP are stored byte for byte and every one is marked
`not scanned for secrets`: in its record (`scanned: false`), in every list, at the gate and in the TUI.
Never put a secret in a screenshot. This is the one exception to principle 3 of `AGENTS.md`.

### Files a plugin keeps

A plugin keeps a file with the step its call is made on through `ctx.attach({ name, mime, bytes })` (a tool's call
or a sidecar's `onStepEnd`, `docs/plugins.md`). The name's extension says the type, as for an agent: text through
redaction, an image as it is. A `.zip` (a browser's trace) is the type `file`: kept as it was given, marked
`not scanned for secrets`, and only for the person. No agent's tool writes one (a `path` or `content` naming a `.zip`
is refused), and `pipeline_attachment_read` gives its facts only, never its bytes. In a session with no run a sidecar
has nowhere to keep a file, and `ctx.attach` is refused.

An image a plugin's tool answers on a step (a browser's screenshot) is kept by kodel itself, not left to the agent:
each one is the next version of `<plugin>-<step>.png` (or `.jpg`).

### A limit: the journal of an open run can be forged

While a run is open only `state.json` has a trusted hash; the journal is at the agent's trust level, as the
patches are (`docs/changes.md`). An agent that writes run files against the rules can append an
`attachment_written` line and put its file in place, around the redaction, the type check and the limits,
and so pass the check below. What such a line cannot do is point out of `attachments/` or pass for
another type. The limit is pinned by `t45_limit_a_forged_journal_line_is_an_attachment`; lifting it
needs the latest hash of each name in the state, which is a new run format.

## At a gate

Every place that asks a person to decide lists the attachments of the run apart from the project files:

- the gate answer to the agent (`waiting.attachments`, `attachments_omitted` past 20, and
  `attachments_fingerprint`), also when the changed files could not be told;
- `kodel gate` and the dialog, with name, type, size, the unscanned mark, and which were written since the
  run stopped there;
- the TUI: one line in the Report, and a second group under Code. A text opens as the diff from its version
  before, `[` and `]` step through the versions, and the header names the step that wrote each. An image
  shows type, size, the mark and the path of the stored file.
- the window: an attachment opened from a waiting gate is shown against what the person saw at the gate before
  (the diff route's `since=<node>:<attempt>`: from the version the run had when it reached that visit), so the
  versions the steps wrote between two looks read as one change; on the first look, against this visit, where
  nothing is marked. A visit the journal does not have falls back to the version before. Opened from a step, it is
  that step's own change, from its version before
  (`t45_gate_diff_counts_from_the_version_seen_at_the_gate_before`).

The diff of two versions is made by git in a folder of its own, with no external diff, no text
conversion, no hooks and no configuration but git's defaults (`t45_version_diff_is_hardened`); without
git the whole text is shown.

**A version written after the look refuses the approval.** A sibling branch of a fork can go on writing
while a gate waits. `kodel gate`, the dialog and the TUI compare the attachments with what they showed and
ask the person to look again; `pipeline_decide_gate` must send back the `attachments_fingerprint` of the
answer the person decided on, and a missing or stale one is refused with the attachments as they are now.
A write that was a no-op changes nothing, and the 200 versions end the loop. A rejection is never held
back. This is not relaxed for a shared tree: an attachment has a writer and a number. The comparison is
made twice: when the person answers, for a refusal in plain words, and again under the run's lock with the
write of the decision, so a version that lands in between is refused and never approved unseen
(`t45_decision_is_held_against_the_attachments_under_the_lock`).

## Comments

A comment at a gate can point at an attachment: `attachment:<name>@<version>:<line>` for a line of a text
(a line the version removed is recorded as that line of the version before), and
`attachment:<name>@<version>` for a version as a whole, which is the only form for an image. The comment
key of the TUI records them, they go back with a rejection like any comment, and a step's finding may use
the same form (a critique of a plan names its lines this way).

A location is an attachment's only if it has this form **and** the run has that name; anything else is a
project path. The TUI writes a project path that starts with `attachment:` as `./attachment:...`.

## The `attachment` check

```yaml
checks:
  - { kind: attachment, name: plan.md, min_lines: 10 }
```

The check passes only when the step itself kept a version of the name in its current visit, and the stored
file still verifies. `min_lines` is for a text and counts the stored (redacted) lines.

- A version written by another step, or in an earlier visit of this one, does not count. A retry inside the
  visit keeps the version written before it.
- When the step was held by a worker's claim at the write, the version counts only if the write carried the
  claim's token: a worker cannot write as another worker's step.
- Two branches of a fork that write the same name do not fail each other: each check judges the version its
  own node wrote.
- Only an agent that works the step through the tools can feed it: the parser refuses the check on a
  `command` node and on a step with `engine:`.
- On a host that keeps no attachments the kind is unknown, so a pipeline with it is refused at
  `pipeline_start` and at every accept; no step waits for a check that cannot run.

## Reports of a step

An agent step may name what it keeps with the run, each with the skeleton it follows and its language:

```yaml
- slug: plan
  kind: agent
  prompt: Explore the repository and write an implementation plan.
  reports:
    - name: plan.md
      language: Russian, code in English
      format: |
        # <title>
        ## TL;DR
        Three to five lines: what is done, what it costs, what is risky.
        ## Open questions
    - name: risks.md
      format: |
        | Risk | Impact | What we do |
    - name: architecture.png
```

- The step's text gets a block "Reports" after the prompt: each report's name, its language and its skeleton,
  fenced as data (the fence is chosen after the placeholders are filled), and how to keep it
  (`pipeline_attachment_write`, the claim token for a worker). The block says that the lines under a heading
  describe what goes there.
- It is a recommendation, not a check: a step that keeps none of its reports still passes. To make one required, add
  the `attachment` check with the same name (above).
- `name` follows the rules of an attachment's name; `format` and `language` are only for a text; a name is listed
  once. A step with `engine:` refuses `reports`: its process cannot keep an attachment with the run.
- Placeholders (`{{task}}`, `{{task.key}}`, ...) are filled in `format` and `language` as in the prompt; a literal
  `{{` in a skeleton is written `\{{`.
- `reports` is part of the step's work: changing a skeleton is a change of the step, like a change of its prompt
  (its statistics start over).
- An older engine refuses a pipeline with `reports` (an unknown field of an agent step); it never runs it without
  the block.

## Formats

Run-state format 2 gained the journal event and no state field; format 1 has no place for it and refuses
the write, and a pipeline with the check, with `UNSUPPORTED_FORMAT_FEATURE` and the offer of
`kodel migrate` (`docs/run-formats.md`). `kodel migrate` leaves `attachments/` alone, and removing a run
removes it.

## What the tests cannot show

A kill on a real disk between the file and its journal line (a hook that fails there stands in), the race
on a path under a real scheduler (a hook between the open and the check stands in) and on Windows, a secret
inside an image, and the layout of the TUI on a person's terminal.

## Files in a chat

Not the attachments above: a person attaches files and photos to a message to a worker session or to a manager in
the window (paste, drag and drop, `+` → "Add files or photos"). The window keeps a chip for each file; a message
goes only when every chip is ready.

- **Limits.** The window shrinks a large image to the smaller of 2048 px and 4 MB and what the engines take: claude's
  2000 px and 3.5 MB, the strictest of the three (its API refuses an image over 5 MB as base64 and scales one over
  about 1568 px itself). An adapter sends an image over 3.5 MB (one the window did not shrink: a GIF, another client)
  as a line naming its copy, never as an image, so a refused image cannot stay in the conversation. The node takes 20 MB a file, 5 files a message, 10 waiting files and 50 MB waiting for a session. A file that
  is not sent is removed after an hour or when its chip is taken away; one that is sent keeps its original for 7 days.
- **Where they live.** The node keeps the originals in `<state base>/chat-files/<project>/<wid>/` (a manager's:
  `<state base>/chat-files/managers/<conversation>/`), each with a small record (`v: 1`) beside it. No agent writes
  there. When the message is sent the node puts a copy in the agent's working folder, `.kodel/chat-files/<owner>/<id>/<name>`,
  which has a `.gitignore` of its own (`*`): `git status`, the gate and the snapshot do not see it. For a manager the
  folder is its own folder (`manager-home`), under the conversation's name.
- **The first message.** The field that starts a session (New session, a manager or a worker) takes files too. A
  session that is not started has no files of its own yet, so the window makes a draft id (32 hex digits) and uploads
  to `POST /v1/drafts/{draft}/attachments`; the node keeps them in `<state base>/chat-files/.drafts/<draft>/` under
  the same limits. `POST /v1/managers` and `POST /v1/projects/<project>/workers` take `draft` and `attachments`: the
  node copies the files for the agent and its holder gives them to the engine with the first turn, read from the
  draft's originals. Once the session runs, each file is linked under the session (a copy where the file system links
  nothing), so its feed shows, opens and saves them as its own. A draft is never taken for a project by a sweep; it
  goes an hour after its files were uploaded, or an hour after they were sent (the holder reads them at the first
  turn; the session keeps its own link, which `agent rm` removes with the rest). A worker's copies sit under the
  draft's id in `.kodel/chat-files/`; later messages use the session's.
- **What the agent gets.** Every file is read from the node's original, never from the copy the agent could have
  swapped, and what it is comes from its bytes, never its name (`packages/cli/src/engine-files.ts`):

  | | claude | codex | opencode |
  |---|---|---|---|
  | an image (PNG, JPEG, GIF, WebP) | an image block | an `image` input (a data URL) | a file of the prompt (a data URI) |
  | a PDF (up to 16 MB) | a document block | the line with the copy's path | a file of the prompt |
  | text (UTF-8, no NUL, up to 256 KB) | a text document block | its words in the message, fenced | a file of the prompt |
  | anything else | the line with the copy's path | the line with the copy's path | the line with the copy's path |

  The words get a line `Attached: <name>` for each file, with `(file: <path of the copy>)` when the engine got nothing
  else of it. A manager of the node has no tool to read a file, so a path is of no use to it: the first three rows
  are how it sees a file. A session that is asleep is continued with the files in its first turn, given by its new
  holder as any message's are (`sdk.files`, an input of the holder that is never stored). A terminal session, a
  session of a run and a plugin's session take no files yet (`attachments` is false for them and the window shows no
  `+`).
- **What the feed and the window show.** The feed (`message.person`) has the words, the line `Attached: <names>` and
  `files: [{id, name, mime, kind}]`: never a path or the bytes. The window shows a picture as a thumbnail under the
  words, at full size on a click, from `GET …/attachments/{att}/content` while the node keeps the original (7 days
  after it was sent); another file by its name. A click on that name opens a text (UTF-8, at most 256 KB) in the same
  viewer, plays a video (`.webm`, `.mp4`) there (the page allows `media-src blob:`; its `Full screen` takes the
  screen, or fills the window where the page may not take it: a webview, some phones' browsers) and saves any other file (a PDF,
  an archive); the viewer has `Download` for what it shows. The desktop app
  saves through the system's Save dialog (`save_file`, `docs/desktop.md`), a browser as a download. A file the node
  no longer keeps is its name alone. The route answers a file of that chat only: a picture as its own type (an image
  by its record and by its bytes) and every other file as `application/octet-stream` with `Content-Disposition:
  attachment`, always with `nosniff` and a policy that allows nothing, so what it serves cannot run as a page. A feed
  a build from before `files` wrote shows the line of names.
- **The agent's folder is the agent's.** The node makes its folders one component at a time without following
  links, makes the copy with `O_EXCL` under a name it chose, checks after the copy that nothing was swapped, and
  removes only a regular file at the place it made. A link, a hard link or a swapped folder refuses the copy. Node has
  no `openat`, so the folders are checked right before and right after each file is made: a swap in the instant
  between a check and an open is narrowed, not closed, and a file made in it is removed by the check after.
- **Removal.** A file taken back with its cross is removed at once; a waiting one is removed after an hour, a sent
  original after 7 days, and the node sweeps both when it starts, every hour after that, and when a session's list of
  waiting files is read, whether the session is still there or not. `project rm` removes the project's originals too.
  A file that has no record for a minute (the node stopped between the two writes of an upload) is a leftover and goes.
  A message that fails to send removes the copies it made and leaves the files waiting. The copies in a working
  folder go with the folder; removing a project from the registry does not touch them (the node "does nothing more there").
  `kodel agent rm` and `agent prune` of a worker session remove its originals and its copies at once, unless another
  record still carries its name (a conversation that was continued keeps the name); a manager conversation's files go
  by the sweep alone, and the copies in the manager's own folder go with it once they are a week old. Every removal
  of a copy checks, right before it, that the folders are the same ones (device and inode) the node made.
- **What the holder reads.** The frame of a message names an original only as `<state>/chat-files/<owner>/<id>.bin`
  or a draft's, `<state>/chat-files/.drafts/<draft>/<id>.bin` (no `..`), and the holder gives it to the engine as an image only when the bytes are of the type the frame says.
- **The desktop app.** The window reaches these routes through Rust like every other (`docs/desktop.md`): a file
  goes as bytes in base64 over the IPC, on the two upload routes only (20 MB, five minutes at most), and a file of a
  chat comes back the same way. The app leaves a drop to the page (`dragDropEnabled: false`), so paste, drop and `+` work
  as in a browser; a chip shows no share while it uploads (the IPC tells none), and its cross cancels the upload in
  Rust (`node_fetch_cancel`).
- **What the agent's tools show the person.** In a session started by hand, a plugin's `ctx.attach` (a browser's
  screenshot, video, PDF or log, `docs/plugins.md`) shows the file in the chat instead of keeping it with a run: the
  worker's server hands it to the session's holder (`notifications/kodel/file`, which the bridge takes from the
  engine's way both ways), the holder keeps it in `<state base>/chat-files/.agents/<wid>/` (as sent: it never waits
  for a message, and goes after 7 days or with the session; 200 files and 500 MB a session at most) and writes `files.shared` in the feed (`from`, the plugin;
  the files as `message.person` names them). The window shows it on the agent's side with the same thumbnail, viewer
  and Download, from the same route, which serves a worker's file of either folder. Like a person's, its content is
  not scanned: the browser takes out what signs someone in before (see its tools).
- **The routes** (`docs/web.md`): `POST`, `GET` and `DELETE` of `…/attachments`, and `GET …/attachments/{att}/content`,
  for a worker and for a manager.
  The body of the upload is the file's bytes; the node checks the device, the Origin and the session before it reads a
  byte. It is the one write that is not JSON, and only on those two routes. Names and text go through redaction; the
  content of a file is never scanned and is marked so.
