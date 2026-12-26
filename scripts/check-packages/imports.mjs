// Imports every public entry of the packed packages under plain Node, with zod 4 installed, and uses the core on it.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const zod = require("zod/package.json").version;
if (!zod.startsWith("4.")) throw new Error(`zod ${zod} is installed, the check wants zod 4`);

const entries = JSON.parse(readFileSync("entries.json", "utf8"));
for (const entry of entries) {
  const m = await import(entry);
  if (Object.keys(m).length === 0) throw new Error(`${entry} exports nothing`);
  console.log(`${entry}: ${Object.keys(m).length} exports`);
}

// The core's schemas (zod/v3, which zod 4 ships) parse a pipeline and refuse a broken one.
const core = await import("@kodel-ai/pipeline-core");
const spec = core.parsePipeline(readFileSync("feature.yaml", "utf8"));
if (spec.nodes.length === 0) throw new Error("the pipeline parsed to no steps");
const broken = core.validatePipeline("version: 1\nname: x\nnodes: 3\n");
if (broken.ok !== false) throw new Error("a broken pipeline passed");
console.log(`parsed ${spec.name}: ${spec.nodes.length} steps; a broken one refused`);

// The core's MCP tools on the SDK the host installed: listed with their input schemas, a bad call refused.
const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { registerHistoryTools } = await import("@kodel-ai/pipeline-core/mcp");
const server = new McpServer({ name: "check", version: "0" });
registerHistoryTools(server, {});
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(a);
const client = new Client({ name: "check", version: "0" });
await client.connect(b);
const { tools } = await client.listTools();
const runs = tools.find((t) => t.name === "history_runs");
if (!runs || runs.inputSchema.type !== "object")
  throw new Error("history_runs has no input schema");
const refused = await client.callTool({ name: "history_run_details", arguments: { run_id: 7 } });
if (refused.isError !== true) throw new Error("a call with a wrong argument was not refused");
console.log(`MCP: ${tools.length} tools listed, a wrong argument refused`);
await client.close();
