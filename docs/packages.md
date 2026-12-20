# The packages a host installs

Kodel Server runs its pipelines on Kodel's engine and shows Kodel's screens in its web app. It installs four libraries
of this repository from npm, all at one version, the CLI's:

| Package | What it is | Needs |
|---|---|---|
| `@kodel-ai/pipeline-core` | The engine: pipeline specs, result checks, the run state machine, the loop of a run behind adapters (`docs/run-loop.md`), the MCP tools (`/mcp`) | `zod` (peer), `@modelcontextprotocol/sdk` (optional peer, for `/mcp`) |
| `@kodel-ai/run-feed` | A run as a person follows it: the rail, the gate, the feed | nothing |
| `@kodel-ai/node-client` | The client of a `/v1` host and the contract of its answers; `/contract-check` holds a host to it | `zod` (optional peer, for `/contract-check`) |
| `@kodel-ai/ui` | The screens (Preact) and their stylesheet, `@kodel-ai/ui/styles.css` | `preact` (peer) |

Every subpath of a package's `exports` in the workspace is published, but `@kodel-ai/ui/web` (the page a node serves,
which renders itself into that page's `#app`).

## How they are built

`node scripts/build-packages.mjs [name ...]` builds each package as npm ships it into `packages/<name>/dist/package`;
the `package.json` of a package in the workspace keeps pointing at `src`, the one it writes there points at the
built files. It builds them in order (each one's types read those of the ones before it) and refuses to build when
their versions differ from the CLI's.

- **JavaScript**: ESM for Node 22.12 or later (and for a browser, `@kodel-ai/ui`), built by Bun with each subpath an
  entry and the code they share in `chunks/`, so a class has one identity whatever subpath imported it. The agent
  docs (`.md`) and the price table (`.json`), which the workspace imports with `with { type }`, are inlined; other
  packages stay imports. A CommonJS host `require`s them through Node's require(esm).
- **Types**: tsc's declarations next to the files, their relative imports given their `.js` files, so a consumer on
  `moduleResolution` `nodenext`, `bundler` or `node10` reads them; `typesVersions` names the subpaths for `node10`,
  which does not read `exports`.

`node scripts/check-packages.mjs` builds them, packs each with `npm pack`, installs the tarballs into a scratch project
with zod 4 and the peers from the registry, imports every entry under plain Node as ESM and with `require`, parses a
pipeline and lists and refuses MCP tool calls on the installed SDK, type-checks a file that imports every entry with
three consumers' settings (library types included), and mounts the run screen in a DOM against a fake `/v1`. It needs
the network to the npm registry; with `--keep` it keeps the scratch project.

## zod 3 and zod 4

The code imports `zod/v3` (Biome refuses a plain `zod`), and the packages take `zod` `^3.25.0 || ^4.0.0` as a peer:
zod 3.25 and every zod 4 ship the zod 3 API at that subpath, so the host's own zod serves both. What a host cannot do
is mix the two: a schema the engine exports (a `zod/v3` schema) does not compose with the host's zod 4 schemas
(`.extend`, `z.object({ ... })`); it parses on its own. Moving the engine to `zod/v4` would lift that, at the price of
every schema and error message of the engine.

## Embedding the screens

A page of another host renders a screen inside `ClientContext` and `PlatformContext`, as the node's page and the
desktop app do; `mountScreen` does it for a page that does not render Preact itself (a React app):

```ts
import { createNodeClient } from "@kodel-ai/node-client";
import { mountScreen, RunScreen } from "@kodel-ai/ui";
import "@kodel-ai/ui/styles.css";
import { h } from "preact";

const client = createNodeClient({
  baseUrl: "https://api.example.com", // the host of /v1
  auth: { kind: "cookie", crossOrigin: true }, // or { kind: "bearer", token }
});
const unmount = mountScreen(element, h(RunScreen, { project, runId }), { client });
```

- The way in: the page's cookie on its own origin (`{ kind: "cookie" }`); with `crossOrigin` on another origin, whose
  host answers CORS with credentials (calls with `credentials: "include"`, the stream with `withCredentials`); or a
  bearer token, which is sent with every call and stream.
- `RunScreen` shows one run of one project: its feed and the gate, the question or the pause that waits, with what
  the host's `/v1/projects/{id}/me` lets the person do. It opens that project whatever the device opened last, and does
  not remember it as the device's choice; a draft of the composer and the view's settings stay in the page's
  `localStorage` under `kodel.` keys, as on the node's page. It fills the box it is given (`.ws-hosted`).
- The platform is empty unless the page gives one (`Platform`): no notifications, folder chooser or voice.
- The stylesheet is the node's page's: besides its classes it styles `html`, `body`, `a`, `button`, `code`, `pre`,
  headings and fields, and reads `data-theme` of `<html>` for the dark theme. A page whose own styles must not change
  mounts the screen in a frame of its own.
- A link to another screen of the node's app (the run's pipeline, its task) is a `#/…` link of the node's page, and a
  file opened from the feed is a `kodel:file-window` event on `window` that the node's workspace answers: a host that
  wants them routes `hashchange` and that event to its own pages; otherwise they do nothing.

## Publishing

Nothing in this repository publishes. To publish a version (the person's):

1. The npm organization `kodel-ai` owns the scope (as for `@kodel-ai/plugin-api` and `@kodel-ai/kodel`); the
   publisher is a member who may publish to it.
2. Build and check them: `node scripts/check-packages.mjs` (which builds them first).
3. Publish in order, so each one's dependencies exist when it does: `npm publish packages/run-feed/dist/package`,
   then `pipeline-core`, `node-client` and `ui` the same way (`publishConfig.access` is `public`).
4. From CI instead: a job on a release tag that runs the same build and check and then `npm publish --provenance` of
   the four, with an automation token of the organization as a secret (`NPM_TOKEN`) and `id-token: write`.

Until the first release the packages follow the CLI's version and change freely, like every format here.
