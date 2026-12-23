#!/usr/bin/env node
// Writes the `tools` of the bundled browser plugin (plugins/browser/kodel-plugin.json) from the Playwright MCP its
// lock file pins, so the manifest says exactly what the sidecar serves and a person consents to that list.
//
//   node scripts/gen-browser-tools.mjs <install dir>
//
// <install dir> is a folder `plugins/browser/install.mjs` filled (KODEL_INSTALL_DIR). Run it again after a change of
// the lock file and commit the manifest.
//
// What is served: the tools of ALLOWED, without `filename` (the agent never chooses where the sidecar writes) and
// without `isolatedContext` (one browser context per step). Property names are snake_case in the manifest (its schema
// subset); the sidecar turns them back into Playwright's camelCase.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Playwright MCP's tools the agent gets. The rest stay closed: code in the page (evaluate, run_code_unsafe), files
 * of the sidecar's own folder (file_upload, drop), the network log (network_request, network_requests), closing the
 * browser (close), emulate_media, and fill_form (a list of objects, which the manifest's schema cannot hold: `type`
 * fills one field at a time). */
const ALLOWED = [
  "browser_navigate",
  "browser_navigate_back",
  "browser_snapshot",
  "browser_take_screenshot",
  "browser_click",
  "browser_type",
  "browser_press_key",
  "browser_hover",
  "browser_select_option",
  "browser_drag",
  "browser_handle_dialog",
  "browser_wait_for",
  "browser_tabs",
  "browser_resize",
  "browser_console_messages",
  "browser_find",
];
const DROPPED = new Set(["filename", "isolatedContext"]);
const SCALAR = ["type", "description", "enum", "minimum", "maximum", "default"];
const TEXT_MAX = 500;

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node scripts/gen-browser-tools.mjs <install dir>");
  process.exit(2);
}
const require = createRequire(join(dir, "package.json"));
const load = (name) => import(pathToFileURL(require.resolve(name)).href);
const { createConnection } = await load("@playwright/mcp");
const { Client } = await load("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await load("@modelcontextprotocol/sdk/inMemory.js");

const server = await createConnection(
  { capabilities: ["core", "core-navigation", "core-tabs", "core-input"], imageResponses: "allow" },
  async () => {
    throw new Error("listing only");
  },
);
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(a);
const client = new Client({ name: "gen-browser-tools", version: "0" });
await client.connect(b);
const { tools } = await client.listTools();

const snake = (name) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const cut = (text) => (text.length <= TEXT_MAX ? text : `${text.slice(0, TEXT_MAX - 1)}…`);

function convert(schema, at) {
  const type = schema.type;
  if (type === "object") {
    const properties = {};
    for (const [name, value] of Object.entries(schema.properties ?? {})) {
      if (DROPPED.has(name)) continue;
      properties[snake(name)] = convert(value, `${at}.${name}`);
    }
    // A property with a default is not the agent's to give.
    const required = (schema.required ?? [])
      .filter((n) => !DROPPED.has(n) && schema.properties?.[n]?.default === undefined)
      .map(snake);
    return {
      type: "object",
      ...(schema.description ? { description: cut(schema.description) } : {}),
      properties,
      ...(required.length > 0 ? { required } : {}),
    };
  }
  if (type === "array") {
    return {
      type: "array",
      ...(schema.description ? { description: cut(schema.description) } : {}),
      items: convert(schema.items, `${at}[]`),
    };
  }
  if (!["string", "number", "integer", "boolean"].includes(type)) {
    throw new Error(
      `${at}: a schema the manifest cannot hold (${JSON.stringify(schema).slice(0, 200)})`,
    );
  }
  const out = {};
  for (const key of SCALAR) {
    if (schema[key] !== undefined)
      out[key] = key === "description" ? cut(schema[key]) : schema[key];
  }
  return out;
}

const served = [];
for (const name of ALLOWED) {
  const tool = tools.find((t) => t.name === name);
  if (tool === undefined) throw new Error(`Playwright MCP no longer has ${name}`);
  served.push({
    name: name.slice("browser_".length),
    description: cut(tool.description),
    runs_in: "sidecar",
    ...(tool.annotations?.readOnlyHint === true ? { read_only: true } : {}),
    ...(name === "browser_wait_for" ? { timeout_s: 120 } : {}),
    input: convert(tool.inputSchema, name),
  });
}

/** The sidecar's own tools beside Playwright MCP's: they do not touch the page, so they pass while a person drives. */
const OWN = [
  {
    name: "state",
    description:
      "Who uses the browser now (you, or the person) and its pages with their addresses. Use it after the person gave the browser back: the references of an earlier snapshot are gone, so take a new one before you click.",
    runs_in: "sidecar",
    screen: false,
    read_only: true,
    input: { type: "object", properties: {} },
  },
  {
    name: "handoff",
    description:
      "Ask the person to do something in this browser that you cannot (sign in, solve a check, choose an account). Say what in `reason`. The step waits for them; end your turn after this call. You are woken with their note when they give the browser back.",
    runs_in: "sidecar",
    screen: false,
    input: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "What the person is asked to do, in one or two sentences.",
        },
      },
      required: ["reason"],
    },
  },
  {
    name: "take_tab",
    description:
      "Take a free page of the workspace's browser (one the person opened, or one another session left) to work in it. Pages are listed by state with their id and whose they are; by default open a page of your own instead.",
    runs_in: "sidecar",
    screen: true,
    input: {
      type: "object",
      properties: {
        page: { type: "string", description: "The page's id, as state lists it (p3)." },
      },
      required: ["page"],
    },
  },
  {
    name: "fresh",
    description:
      "Work the rest of this step in a clean browser of your own: no sign-in, no cookie and no page of the workspace's browser. It goes when the step ends.",
    runs_in: "sidecar",
    screen: true,
    input: { type: "object", properties: {} },
  },
];

const file = new URL("../plugins/browser/kodel-plugin.json", import.meta.url);
const manifest = JSON.parse(readFileSync(file, "utf8"));
manifest.tools = [...served, ...OWN];
writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(
  `${manifest.tools.length} tools written: ${manifest.tools.map((t) => t.name).join(", ")}`,
);
process.exit(0);
