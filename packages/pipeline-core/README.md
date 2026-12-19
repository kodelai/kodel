# @kodel-ai/pipeline-core

The engine of [Kodel](https://github.com/kodelai/kodel): pipeline specs, result checks, the run state machine, routing,
redaction, and the loop of a run behind adapters (`RunStore`, `EffectExecutor`, `Clock`, `Owners`, `Wake`,
`Redactor`). It does no I/O of its own: a host gives it storage, processes and time.

    npm install @kodel-ai/pipeline-core zod

- `zod` is a peer: `^3.25.0 || ^4.0.0` (the engine uses the zod 3 API at `zod/v3`, which both ship).
- `@kodel-ai/pipeline-core/mcp`, the MCP tools bound to the engine, needs `@modelcontextprotocol/sdk` (an optional peer).
- ESM for Node 22.12 or later; a CommonJS host `require`s it.

The subpaths: `.`, `/analysis`, `/cards`, `/hooks`, `/mcp`, `/node`, `/plugins`, `/plugins/author`, `/registry`,
`/serve`, `/settings`, `/settings/topics`, `/queue`. Kodel's `docs/run-loop.md` and `docs/packages.md` say how a host
uses them.
