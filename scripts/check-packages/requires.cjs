// A CommonJS host (a NestJS server built to CommonJS) requires the ESM packages: Node's require(esm), 22.12 and later.
const { readFileSync } = require("node:fs");

const entries = JSON.parse(readFileSync("entries.json", "utf8"));
for (const entry of entries) {
  const m = require(entry);
  if (Object.keys(m).length === 0) throw new Error(`${entry} exports nothing`);
}
const { parsePipeline } = require("@kodel-ai/pipeline-core");
if (parsePipeline(readFileSync("feature.yaml", "utf8")).nodes.length === 0)
  throw new Error("the pipeline parsed to no steps");
console.log(`required ${entries.length} entries`);
