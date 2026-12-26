# @kodel-ai/plugin-api

Types and test helpers for writing [Kodel](https://github.com/kodelai/kodel) plugins (plugin api 2).

You do not need this package for a plugin to run: on a Kodel node, `import … from "@kodel-ai/plugin-api"` resolves to
the node's own copy. Install it for the types and the tests:

    npm install --save-dev @kodel-ai/plugin-api typescript

```ts
import { type KodelPlugin, PluginError } from "@kodel-ai/plugin-api";
import type manifest from "./kodel-plugin.js"; // kodel-plugin.d.ts, written by `kodel plugin types .`

export default {
  setup(host) {
    host.tools.handle("forecast", async ({ city, days }, ctx) => {
      const res = await fetch(`https://api.weather.example.com/v1/forecast?city=${city}&days=${days}`, {
        headers: { Authorization: `Bearer ${ctx.options.token}` },
        signal: ctx.signal,
      });
      if (!res.ok) throw new PluginError("WEATHER_FAILED", `The weather service answered ${res.status}`);
      return await res.json();
    });
  },
} satisfies KodelPlugin<typeof manifest>;
```

- `KodelPlugin<typeof manifest>`, `PluginHost`, `CallContext`, `ProjectContext`, `RunContext`, `AgentStep`,
  `CheckResult`, `TaskTracker` and the task types: the JS-API of api 2.
- `PluginError`, `isPluginError`: errors with a code (`{ code, message, details?, retryable? }` on the wire).
- `agentStep(hooks)`: a kind of step built on Kodel's agent step.
- `checkPermission(permissions, request)`: whether an action fits the manifest's `permissions`, by the node's code.
- `@kodel-ai/plugin-api/testing`: `createTestHost(plugin, { manifest, options, run, fetch })` runs the plugin in your
  test with fake options, run and network: `callTool`, `callCheck`, `callStep`, `dynamicTools`, `callTasks`,
  `requests`.

The guide is `docs/plugins.md` of Kodel.
