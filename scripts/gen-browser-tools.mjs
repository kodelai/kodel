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

/** Playwright MCP's tools the agent gets. The rest stay closed: code in the page and in the sidecar (evaluate,
 * run_code_unsafe), the sign-ins of the browser (cookie_*, localstorage_*, sessionstorage_*, storage_state,
 * set_storage_state), files of the sidecar's own folder (file_upload, drop), closing the browser (close), its config
 * (get_config), Playwright's own window (annotate, resume), its own trace (the sidecar keeps one per step), and
 * fill_form (a list of objects, which the manifest's schema cannot hold: `type` fills one field at a time). */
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
  "browser_network_requests",
  "browser_network_request",
  "browser_verify_element_visible",
  "browser_verify_text_visible",
  "browser_verify_list_visible",
  "browser_verify_value",
  "browser_generate_locator",
  "browser_mouse_click_xy",
  "browser_mouse_move_xy",
  "browser_mouse_drag_xy",
  "browser_mouse_down",
  "browser_mouse_up",
  "browser_mouse_wheel",
  "browser_emulate_media",
  "browser_pdf_save",
  "browser_highlight",
  "browser_hide_highlight",
  "browser_route",
  "browser_route_list",
  "browser_unroute",
  "browser_network_state_set",
  "browser_start_recording",
  "browser_stop_recording",
  "browser_start_video",
  "browser_stop_video",
];
/**
 * `upstream` and `allowOrigin` (route): the sidecar would fetch a page itself, with the context's cookies; `bodyFile`
 * (route): a file of the sidecar's folder served into a page; `size` (start_video): an object the manifest's schema
 * cannot hold, the page's own size is recorded.
 */
const DROPPED = new Set([
  "filename",
  "isolatedContext",
  "upstream",
  "allowOrigin",
  "bodyFile",
  "size",
]);
/** The tools whose result the person may be shown in the chat (a run keeps it with the step): `attach`. */
const SHOWN = new Set([
  "browser_take_screenshot",
  "browser_pdf_save",
  "browser_stop_video",
  "browser_console_messages",
  "browser_network_requests",
  "browser_network_request",
]);
const ATTACH = {
  type: "boolean",
  description:
    "Show the result to the person as a file in the chat, to open and download (in a run: kept with the step). Only when they asked to see it.",
};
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
  {
    capabilities: [
      "core",
      "core-navigation",
      "core-tabs",
      "core-input",
      "network",
      "devtools",
      "pdf",
      "vision",
      "testing",
    ],
    imageResponses: "allow",
  },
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
  // `X or null` (emulate_media: null puts a feature back): the manifest holds X; leaving it out keeps the page's.
  if (Array.isArray(schema.anyOf)) {
    const real = schema.anyOf.filter((s) => s.type !== "null");
    if (real.length === 1 && real.length < schema.anyOf.length) {
      return convert({ ...real[0], description: schema.description ?? real[0].description }, at);
    }
  }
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
    input: SHOWN.has(name)
      ? (() => {
          const input = convert(tool.inputSchema, name);
          return { ...input, properties: { ...input.properties, attach: ATTACH } };
        })()
      : convert(tool.inputSchema, name),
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
