# @kodel-ai/node-client

The client of a [Kodel](https://github.com/kodelai/kodel) `/v1` host (a node, or Kodel Server) and the contract of its
answers.

    npm install @kodel-ai/node-client

```ts
import { createNodeClient } from "@kodel-ai/node-client";

const client = createNodeClient({
  baseUrl: "https://api.example.com",
  auth: { kind: "bearer", token }, // or { kind: "cookie" }, or { kind: "cookie", crossOrigin: true }
});
client.setProject("app");
const sessions = await client.sessions();
```

`@kodel-ai/node-client/contract-check` holds a host to the contract (`checkContract`); it needs `zod`
(`^3.25.0 || ^4.0.0`, an optional peer). ESM for Node 22.12 or later and for browsers.
