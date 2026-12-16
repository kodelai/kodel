/**
 * The tools of a plugin's author (plugin api 2, section 14 of the guide): the folder `kodel plugin new` writes, and
 * `kodel-plugin.d.ts`, which `kodel plugin types` writes from the manifest so `KodelPlugin<typeof manifest>` knows the
 * plugin's tools, checks, kinds of steps and options. Writing runs nothing and trusts nothing.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  MANIFEST_FILE,
  PLUGIN_ID,
  parseFrom,
  parseManifest,
} from "@kodel-ai/pipeline-core/plugins";
import { pluginPlace, pluginStatuses } from "./admin";

export const TYPES_FILE = "kodel-plugin.d.ts";
export const AUTHOR_ENTRY = "plugin.ts";

/** The version of `@kodel-ai/plugin-api` a new plugin asks for in its `devDependencies`. */
export const PLUGIN_API_VERSION = "^0.1.0";

/**
 * `kodel-plugin.d.ts` of a manifest: the manifest as a literal type, the default export of `./kodel-plugin.js`, so
 * `import type manifest from "./kodel-plugin.js"` and `KodelPlugin<typeof manifest>` type the handlers by name. The
 * manifest must be one Kodel reads; its problems are the error.
 */
export function pluginTypesText(manifestText: string): string {
  parseManifest(manifestText);
  const raw = JSON.parse(manifestText) as unknown;
  return `// Written by \`kodel plugin types\` from kodel-plugin.json: do not edit, run it again after a change.
// In plugin.ts: import type manifest from "./kodel-plugin.js";  ...  satisfies KodelPlugin<typeof manifest>
declare const manifest: ${literalType(raw, "")};
export default manifest;
`;
}

/** JSON as a TypeScript type: every string, number and boolean its literal, every list a readonly tuple. */
function literalType(v: unknown, indent: string): string {
  const inner = `${indent}  `;
  if (v === null) return "null";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    if (v.length === 0) return "readonly []";
    return `readonly [\n${v.map((x) => `${inner}${literalType(x, inner)}`).join(",\n")},\n${indent}]`;
  }
  if (typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    return `{\n${entries
      .map(([k, x]) => `${inner}readonly ${JSON.stringify(k)}: ${literalType(x, inner)};`)
      .join("\n")}\n${indent}}`;
  }
  return "unknown";
}

export interface AuthorPluginOptions {
  description?: string;
  /** The name of the example tool; `hello` when absent. */
  tool?: string;
}

/** The manifest of a new plugin of tools, api 2: a tool, a host it may reach, a secret token. */
export const authorManifest = (id: string, o: AuthorPluginOptions = {}) => ({
  id,
  version: "0.1.0",
  api: 2,
  entry: AUTHOR_ENTRY,
  description: o.description ?? "Tools for the agent.",
  permissions: { network: ["api.example.com"] },
  options: {
    type: "object",
    properties: {
      token: {
        type: "string",
        secret: true,
        title: "API token",
        description: "The token of api.example.com; the person sets it on the plugin's screen.",
      },
    },
    required: ["token"],
  },
  tools: [
    {
      name: o.tool ?? "hello",
      description: "Say hello to someone, in the words of api.example.com.",
      read_only: true,
      input: {
        type: "object",
        properties: { name: { type: "string", description: "Who to greet." } },
        required: ["name"],
      },
    },
  ],
});

const code = (
  tool: string,
) => `import { type KodelPlugin, PluginError } from "@kodel-ai/plugin-api";
import type manifest from "./kodel-plugin.js";

// One handler for each tool of kodel-plugin.json. A handler gets the checked arguments and ctx: the options of the
// project (secrets too), the run when there is one, and a signal to pass on. Never write to process.stdout.
export default {
  setup(host) {
    host.tools.handle(${JSON.stringify(tool)}, async ({ name }, ctx) => {
      const res = await fetch(\`https://api.example.com/v1/greeting?name=\${encodeURIComponent(name)}\`, {
        headers: { Authorization: \`Bearer \${ctx.options.token}\` },
        signal: ctx.signal,
      });
      if (!res.ok) throw new PluginError("GREETING_FAILED", \`api.example.com answered \${res.status}\`);
      return await res.json();
    });
  },
} satisfies KodelPlugin<typeof manifest>;
`;

const test = (tool: string) => `import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestHost } from "@kodel-ai/plugin-api/testing";
import manifest from "../kodel-plugin.json" with { type: "json" };
import plugin from "../plugin.ts";

test("${tool} asks the API with the token", async () => {
  const host = await createTestHost(plugin, {
    manifest,
    options: { token: "test-123" },
    fetch: async (req) => Response.json({ greeting: \`Hello, \${new URL(req.url).searchParams.get("name")}!\` }),
  });
  try {
    assert.deepEqual(await host.callTool(${JSON.stringify(tool)}, { name: "Ann" }), { greeting: "Hello, Ann!" });
    assert.equal(host.requests[0]?.headers.get("authorization"), "Bearer test-123");
  } finally {
    host.close();
  }
});
`;

const readme = (id: string, tool: string) => `# ${id}

A Kodel plugin (api 2): tools an agent may call. The guide: docs/plugins.md of Kodel.

- \`kodel-plugin.json\` — what the plugin does and what it may do (\`permissions\`), its options and secrets.
- \`plugin.ts\` — the code. Node runs it as it is (erasable TypeScript only: no enum, namespace or decorators).
- \`kodel-plugin.d.ts\` — the manifest as types; run \`kodel plugin types .\` after each change of the manifest.

Try a tool without installing anything (no network but the mock):

    kodel plugin test . --tool ${tool} --args '{"name":"Ann"}' --option token=test-123 --mock-fetch fixtures/${tool}.json

Check a rule before you rely on it:

    kodel plugin permissions . --network https://api.example.com/v1/greeting

Unit tests (\`npm install\` once, for the types and \`createTestHost\`):

    npm test

Turn it on (the person, on the plugin's screen or with commands):

    kodel plugin add .
    kodel plugin trust ${id}
`;

const changelog = `# Changelog

## 0.1.0

- First version.
`;

const tsconfig = {
  compilerOptions: {
    target: "ES2023",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    strict: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    erasableSyntaxOnly: true,
    verbatimModuleSyntax: true,
    resolveJsonModule: true,
    skipLibCheck: true,
    types: ["node"],
  },
  include: ["*.ts", "test/**/*.ts"],
};

/** The files of a new plugin, by path inside its folder. */
export function authorPluginFiles(id: string, o: AuthorPluginOptions = {}): Record<string, string> {
  if (!PLUGIN_ID.test(id)) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `"${id}" is not a plugin id (lowercase letters, digits and -, 2 to 31 long, starting with a letter)`,
    );
  }
  const tool = o.tool ?? "hello";
  const manifestText = `${JSON.stringify(authorManifest(id, o), null, 2)}\n`;
  try {
    parseManifest(manifestText);
  } catch (e) {
    // The name of the tool (its length with the id) or the id itself: said before anything is written.
    throw new KodelError("INVALID_ARGUMENTS", e instanceof Error ? e.message : String(e));
  }
  const pkg = {
    name: id,
    version: "0.1.0",
    private: true,
    type: "module",
    scripts: {
      test: 'node --test "test/**/*.test.ts"',
      types: "kodel plugin types .",
      check: "tsc",
    },
    devDependencies: {
      "@kodel-ai/plugin-api": PLUGIN_API_VERSION,
      "@types/node": "^22.0.0",
      typescript: "^5.8.0",
    },
  };
  return {
    "kodel-plugin.json": manifestText,
    [AUTHOR_ENTRY]: code(tool),
    [TYPES_FILE]: pluginTypesText(manifestText),
    "package.json": `${JSON.stringify(pkg, null, 2)}\n`,
    "tsconfig.json": `${JSON.stringify(tsconfig, null, 2)}\n`,
    "README.md": readme(id, tool),
    "CHANGELOG.md": changelog,
    "test/plugin.test.ts": test(tool),
    [`fixtures/${tool}.json`]: `${JSON.stringify({ greeting: "Hello, Ann!" }, null, 2)}\n`,
    ".gitignore": "node_modules/\n",
  };
}

/** Write a new plugin into `dir`, which must not exist or be empty. Returns the files written. */
export async function writeAuthorPlugin(
  dir: string,
  id: string,
  o: AuthorPluginOptions = {},
): Promise<string[]> {
  const files = authorPluginFiles(id, o);
  let existing: string[] = [];
  try {
    existing = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing.length > 0) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${dir} is not empty: a new plugin goes into a folder of its own`,
    );
  }
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), text);
  }
  return Object.keys(files);
}

/**
 * The manifest of a plugin this project has (a task source of the project's settings) and its options, for
 * `kodel plugin permissions --plugin`. Its permissions are as the manifest declares them: the person's cutting down
 * comes with the trust of api 2.
 */
export async function installedPluginManifest(
  root: string,
  id: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ manifestText: string; options: Record<string, unknown> }> {
  const place = await pluginPlace(root, env);
  const status = (await pluginStatuses(place)).find((s) => s.id === id);
  if (status === undefined) {
    throw new KodelError("PLUGIN_NOT_FOUND", `this project has no plugin "${id}"`, undefined, {
      plugin: id,
    });
  }
  const dir = place.store.sourceDir(id, parseFrom(status.from));
  const manifestText = await readFile(join(dir, MANIFEST_FILE), "utf8");
  return { manifestText, options: status.options ?? {} };
}
