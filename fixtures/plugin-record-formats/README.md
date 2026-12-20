# Record fixtures of installed plugins

Golden files of the one record of an installed plugin (`<state base>/plugins/installed/<id>.json`, TASK-Y5R7, task 6),
one directory per `v`. The record is machine-local state, not history: one codec in
`packages/pipeline-core/src/plugins/installed.ts`, whose `decode` ignores unknown optional fields of a known `v` and
refuses a newer `v` with "upgrade kodel", and whose `encode` writes every field or refuses.
`packages/pipeline-core/test/plugin-record.test.ts` opens every file here and writes it back as it was read.

`v1/jira.json` holds every field of v1: a git source with its ref, a person's trust, cuts, the node's options, the
connector, a project with all four parts (on, off with a reason) and its own options, a project whose part is off
because its plugin came from another source, and the note of the migration. `v1/github-bundled.json` is the plugin
bundled with kodel: no trust, two parts on. Both were written by hand before any build wrote the record; the first
build that writes one replaces them with files it wrote.
