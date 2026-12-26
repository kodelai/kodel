# Record fixtures of the Queue

Golden files of a project's Queue (`<state base>/queue/<project>/queue.json`, `docs/serve.md`, "The Queue"), one
directory per `v`. The record is machine-local state of the node: one codec in
`packages/pipeline-core/src/queue/record.ts`. `packages/pipeline-core/test/queue-record.test.ts` opens every file
here.

`v1/queue.json` was written by the real `updateQueue` of `@kodel-ai/local` with `applyQueueOp` and `holdTask`: a
person's entry, a pin, a person's hold, a hold after a failed run and a hold after a pull request closed unmerged
(`pr_closed`, F25 of the GitHub e2e). The times are neutral values. It is written back field for field as it was read.

`v1/queue-newer-hold.json` is the same record with the reason of its last hold changed by hand to one this kodel does
not know, as a newer kodel that adds a kind would write it. It is read, not refused: that task stays held, as after a
run (`run_ended_open`), and the rest of the Queue goes on.
