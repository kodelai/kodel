# Fixtures of the drive's memory

Golden files of the memory of the host's drive (`drive.json` in a project's folder under the node's state base,
decision V13), one directory per `v`. It says how many turns the node gave for each attempt of a step, by
`turnKey`, so a node that restarts does not give an agent the turns it already gave. It is machine-local state, not
history: one codec in `packages/pipeline-core/src/serve/drive-memory.ts`, whose `decode` ignores unknown optional
fields of a known `v` and refuses a newer `v` with "upgrade kodel". `packages/pipeline-core/test/drive-memory.test.ts`
opens every file here and writes it back as it was read.

`v1/drive.json` was written by the real `fileDriveMemory` of `@kodel-ai/local` (not by hand), with a neutral run id
and one key of each kind: a step's turns, a turn after an answered question (`?q_1`), an intervention (`!i1`) and
its end (`!r1`).
