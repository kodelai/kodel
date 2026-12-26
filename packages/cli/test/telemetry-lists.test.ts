/** What a new route, error code or kind of step owes the usage data (AGENTS.md, "Usage data"). */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  API_CODES,
  APP_CODES,
  BUILTIN_PLUGINS,
  CHECK_KINDS,
  ROUTE_ACTIONS,
  SOCKET_ACTIONS,
  STEP_KINDS,
} from "@kodel-ai/node-client/telemetry";
import { defaultRegistry } from "@kodel-ai/pipeline-core";
import { routeKey, SCOPE, UPGRADE_ROUTES } from "../src/web/scope";

const root = join(import.meta.dir, "../../..");

test("telemetry_every_route_that_writes_has_an_action_or_says_why_not", () => {
  const writes = SCOPE.filter((r) => r.method !== "GET").map(routeKey);
  expect(Object.keys(ROUTE_ACTIONS).sort()).toEqual([...new Set<string>(writes)].sort());
  expect(Object.keys(SOCKET_ACTIONS).sort()).toEqual([...UPGRADE_ROUTES].sort());
});

test("telemetry_every_kind_of_step_check_and_plugin_of_ours_is_counted_by_name", () => {
  const registry = defaultRegistry();
  for (const kind of registry.nodeKinds()) expect(STEP_KINDS as readonly string[]).toContain(kind);
  for (const kind of registry.checkKinds())
    expect(CHECK_KINDS as readonly string[]).toContain(kind);
  expect([...BUILTIN_PLUGINS].sort() as string[]).toEqual(
    readdirSync(join(root, "plugins")).sort(),
  );
});

/** Words of the sources that look like a code and are none. */
const NO_CODES = new Set(["pipeline_proposals", "sent_back", "update_done", "near_field"]);

test("telemetry_every_error_code_of_the_node_and_the_app_is_in_the_list", () => {
  const found = new Set<string>();
  const read = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) read(path);
      else if (entry.name.endsWith(".ts")) {
        for (const m of readFileSync(path, "utf8").matchAll(
          /(?:code: |fail\([^()"]{0,40}|refuse\([^()"]{0,40}|refused\(\d+, )"([a-z]+(?:_[a-z0-9]+)*)"/g,
        ))
          found.add(m[1] as string);
      }
    }
  };
  for (const folder of ["web", "node", "voice"]) read(join(root, "packages/cli/src", folder));
  const known = new Set<string>(API_CODES);
  expect([...found].filter((c) => !known.has(c) && !NO_CODES.has(c)).sort()).toEqual([]);

  const rust = readFileSync(join(root, "apps/desktop/src-tauri/src/error.rs"), "utf8");
  const app = [...rust.matchAll(/&str = "([A-Z][A-Z_]+)"/g)].map((m) => m[1] as string);
  expect(app.length).toBeGreaterThan(20);
  const listed = new Set<string>(APP_CODES);
  expect(app.filter((c) => !listed.has(c))).toEqual([]);
});
