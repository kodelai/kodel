#!/usr/bin/env node
/**
 * The pure helpers of `@kodel-ai/plugin-api` that a plugin's process gets from `kodel-plugin-host` (TASK-RDET): `html`,
 * `escape` and `TOOL_ICONS`. The host script imports nothing but `node:` modules and is copied alone into the node's
 * sandbox, so it carries a copy of their source, written here from the package's own files and kept between two marks
 * in `packages/cli/src/plugin-host.ts`.
 *
 *   node scripts/plugin-host-api.mjs           exit 1 when the copy differs from the package
 *   node scripts/plugin-host-api.mjs --write   write the copy again
 *
 * A test runs the same check, and runs the same cases through the package and through a real plugin process.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "packages", "plugin-api", "src");
export const HOST_FILE = join(ROOT, "packages", "cli", "src", "plugin-host.ts");

export const BEGIN =
  "// BEGIN plugin-api helpers: written by `node scripts/plugin-host-api.mjs --write` from packages/plugin-api/src";
export const END = "// END plugin-api helpers";

/** The rich-text types `html` builds, with their doc comments, from `types.ts`. */
const TYPES = ["Rich", "BadgeTone", "RichNode"];

/** A declaration of `types.ts` up to the blank line after it, with the doc comment right before it. */
function declaration(text, name) {
  const at = text.search(new RegExp(`^export (interface|type) ${name}\\b`, "m"));
  if (at < 0) throw new Error(`plugin-host-api: types.ts declares no ${name}`);
  const end = text.indexOf("\n\n", at);
  let start = at;
  if (text.slice(0, at).endsWith("*/\n")) start = text.lastIndexOf("/**", at);
  return text.slice(start, end < 0 ? text.length : end + 1);
}

/** A module of the package as code of the host: no imports (the types come from above), nothing exported. */
const unexported = (text) =>
  text
    .replace(/^import type [^;]+;\n\n?/gm, "")
    .replace(/^export /gm, "")
    .trimEnd();

/** The block the host should carry, marks included. */
export function expectedBlock() {
  const read = (file) => readFileSync(join(SRC, file), "utf8");
  const types = read("types.ts");
  const parts = [
    BEGIN,
    "// (types.ts, icons.ts, html.ts); never edit it by hand.",
    "",
    unexported(TYPES.map((name) => declaration(types, name)).join("\n")),
    "",
    unexported(read("icons.ts")),
    "",
    unexported(read("html.ts")),
    END,
  ];
  return parts.join("\n");
}

/** The block the host carries now, marks included. */
export function currentBlock(hostText = readFileSync(HOST_FILE, "utf8")) {
  const start = hostText.indexOf(BEGIN);
  const end = hostText.indexOf(END);
  if (start < 0 || end < start) throw new Error(`plugin-host-api: no block in ${HOST_FILE}`);
  return hostText.slice(start, end + END.length);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const host = readFileSync(HOST_FILE, "utf8");
  const now = currentBlock(host);
  const want = expectedBlock();
  if (process.argv.includes("--write")) {
    if (now !== want)
      writeFileSync(
        HOST_FILE,
        host.replace(now, () => want),
      );
  } else if (now !== want) {
    console.error(
      "packages/cli/src/plugin-host.ts carries an old copy of the plugin api's helpers: run node scripts/plugin-host-api.mjs --write",
    );
    process.exit(1);
  }
}
