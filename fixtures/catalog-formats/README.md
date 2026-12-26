# Catalog fixtures of connectors

The node's catalog of connectors (`<state base>/connectors/catalog.yaml`) is a person's file with `version`. Version 2 is
a catalog the migration of the plugins into their one records (TASK-Y5R7, task 6) took a connector out of; it holds
what version 1 holds, and an older kodel answers "upgrade kodel" for it. `v2/catalog.yaml` is read and written back by
`packages/pipeline-core/test/connector-catalog.test.ts`.
