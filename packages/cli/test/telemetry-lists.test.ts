/** What a new route, error code or kind of step owes the usage data (AGENTS.md, "Usage data"). */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AutostartView } from "@kodel-ai/node-client";
import {
  API_CODES,
  APP_CODES,
  BUILTIN_PLUGINS,
  CHECK_KINDS,
  CODES,
  choiceOf,
  endOf,
  REFUSAL_CODES,
  ROUTE_ACTIONS,
  SOCKET_ACTIONS,
  STEP_KINDS,
} from "@kodel-ai/node-client/telemetry";
import { defaultRegistry } from "@kodel-ai/pipeline-core";
import { stopProblem } from "../../ui/src/board-model";
import type { ManualRestartWhy } from "../src/manual-restart";
import type { ManualRefusalWhy } from "../src/manual-start";
import type { ManualStopWhy } from "../src/manual-stop";
import { routeKey, SCOPE, UPGRADE_ROUTES } from "../src/web/scope";
import type { PreflightCode } from "../src/worker-launcher";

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

test("telemetry_every_reason_a_start_a_restart_or_a_stop_is_refused_for_is_in_the_list", () => {
  // The compiler keeps the table complete: a new reason does not type-check until it is named here.
  const reasons: Record<ManualRefusalWhy | ManualRestartWhy | ManualStopWhy | PreflightCode, true> =
    {
      agent_failed: true,
      agent_unreadable: true,
      alive: true,
      already_stopped: true,
      blocked: true,
      busy: true,
      conflict: true,
      connectors: true,
      done: true,
      engine_not_found: true,
      engine_not_signed_in: true,
      engine_too_old: true,
      folder_not_trusted: true,
      foreign_checkout: true,
      full: true,
      has_run: true,
      identity_unknown: true,
      no_agent: true,
      no_lock: true,
      no_pipeline: true,
      not_gone: true,
      not_ready: true,
      not_started: true,
      not_stopped: true,
      run_over: true,
      sandbox_not_signed_in: true,
      starting: true,
      unknown_run: true,
      waiting: true,
    };
  expect(Object.keys(reasons).sort()).toEqual([...REFUSAL_CODES].sort());
  const refused = { status: "refused", why: "not_ready", reason: "acme" };
  expect(endOf({ step: "done", result: refused }).refused).toBe("not_ready");
  expect(endOf({ result: { ...refused, code: "sandbox_not_signed_in" } }).refused).toBe(
    "sandbox_not_signed_in",
  );
});

test("telemetry_every_reason_the_board_stops_for_has_a_code", () => {
  const view = { on: true, setting: true };
  const codes = (
    [
      { ...view, stop: { kind: "limit", line: "x" } },
      { ...view, stop: { kind: "launch", line: "x" } },
      { ...view, stop: { kind: "dead", line: "x" } },
      { ...view, why: "x", stop: { kind: "blocked", line: "x", code: "sandbox_not_signed_in" } },
      { ...view, why: "no pipeline loads, so no task can start" },
      { ...view, why: "acme" },
    ] as AutostartView[]
  ).map((a) => stopProblem(a)?.code ?? "none");
  expect(codes).toEqual([
    "engine_limit",
    "not_started",
    "agents_failed",
    "sandbox_not_signed_in",
    "no_pipeline",
    "not_ready",
  ]);
  for (const code of codes) expect(CODES).toContain(code);
  const stop = { kind: "blocked", line: "x", code: "engine_not_found", engine: "codex" } as const;
  expect(stopProblem({ ...view, why: "x", stop })?.engine).toBe("codex");
});

test("telemetry_the_engine_a_person_signs_in_is_the_choice", () => {
  expect(choiceOf("/v1/node/engines/codex/login", undefined)).toBe("codex");
  expect(choiceOf("/v1/node/engines/acme/login", {})).toBe("other");
});
