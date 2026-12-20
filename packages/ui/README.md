# @kodel-ai/ui

The screens of [Kodel](https://github.com/kodelai/kodel) (Preact), for a page that gives them the client of a `/v1`
host and a platform.

    npm install @kodel-ai/ui preact

```ts
import { createNodeClient } from "@kodel-ai/node-client";
import { mountScreen, RunScreen } from "@kodel-ai/ui";
import "@kodel-ai/ui/styles.css";
import { h } from "preact";

const client = createNodeClient({ baseUrl: "https://api.example.com", auth: { kind: "cookie", crossOrigin: true } });
const unmount = mountScreen(element, h(RunScreen, { project: "app", runId }), { client });
```

`RunScreen` shows one run: its feed and the gate, question or pause that waits. A page that renders Preact itself puts
a screen inside `ClientContext.Provider` and `PlatformContext.Provider`. The stylesheet also styles `html`, `body` and
plain elements; Kodel's `docs/packages.md` says what a host should know.
