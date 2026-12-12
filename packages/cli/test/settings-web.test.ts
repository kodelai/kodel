/**
 * TASK-9W9E: the settings routes of the node, as a paired device calls them: read, a change from a settings screen,
 * and a manager's proposal accepted with the person's edits or discarded. A credential typed in a body reaches its
 * store and nothing else: no audit line, no answer.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeSettingsService } from "../src/settings-node";
import { DeviceStore } from "../src/web/devices";
import { COOKIE, createHandler, type WebRequest, type WebResponse } from "../src/web/handler";
import { sourceOf } from "./web-source";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-sw-"));
  await mkdir(join(base, "projects", "etude"), { recursive: true });
  await writeFile(
    join(base, "projects", "etude", "config.yaml"),
    "version: 1\nworktree:\n  mode: off\n",
  );
  await writeFile(
    join(base, "projects.yaml"),
    "version: 3\nprojects:\n  - id: etude\n    uuid: 0198f0a2-0000-7000-8000-000000000001\n    path: /p/etude\n",
  );
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

function request(method: string, path: string, cookie: string, body?: unknown): WebRequest {
  const url = new URL(path, `http://${HOST}`);
  return {
    method,
    path: url.pathname,
    query: url.searchParams,
    headers: {
      host: HOST,
      cookie: `${COOKIE}=${cookie}`,
      ...(method === "GET" ? {} : { origin: `http://${HOST}`, "content-type": "application/json" }),
    },
    body: JSON.stringify(body ?? {}),
    ip: "10.0.0.1",
  };
}

async function node() {
  const devices = new DeviceStore(join(base, "web"));
  const audit: string[] = [];
  const settings = nodeSettingsService({ base, docker: async () => true });
  const handler = createHandler({
    source: sourceOf([]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: (line) => audit.push(line),
    settings,
  });
  const cookie =
    (await devices.redeemPairing((await devices.createPairing()).code, "phone"))?.credential ?? "";
  return { handler, cookie, audit, settings };
}

describe("TASK-9W9E the settings routes", () => {
  test("9w9e_a_device_reads_and_changes_a_section_from_what_it_saw", async () => {
    const { handler, cookie, audit } = await node();
    const read = await handler.handle(
      request("GET", "/v1/settings?scope=project&project=etude&section=runs", cookie),
    );
    expect(read.status).toBe(200);
    const views = bodyOf(read).settings as { id: string; value?: unknown }[];
    expect(views.find((v) => v.id === "project.worktree.mode")?.value).toBe("off");
    const changed = await handler.handle(
      request("POST", "/v1/settings", cookie, {
        scope: "project",
        project: "etude",
        values: [{ setting: "project.worktree.mode", from: "off", to: "auto" }],
      }),
    );
    expect(changed.status).toBe(200);
    expect(await readFile(join(base, "projects", "etude", "config.yaml"), "utf8")).toContain(
      "mode: auto",
    );
    expect(audit.at(-1)).toContain("changed settings in Settings: project.worktree.mode");
    // Seen as off, it is auto now: a conflict that names the key, its from and its now.
    const stale = await handler.handle(
      request("POST", "/v1/settings", cookie, {
        scope: "project",
        project: "etude",
        values: [{ setting: "project.worktree.mode", from: "off", to: "auto" }],
      }),
    );
    expect(stale.status).toBe(409);
    expect(bodyOf(stale)).toMatchObject({
      code: "settings_changed",
      changed: [{ setting: "project.worktree.mode", from: "off", now: "auto" }],
    });
  });

  test("9w9e_the_settings_routes_refuse_a_call_without_a_paired_device", async () => {
    const { handler } = await node();
    const anon = await handler.handle(request("GET", "/v1/settings?scope=node", "nope"));
    expect(anon.status).toBe(401);
  });

  test("9w9e_accept_from_a_card_applies_the_edits_and_keeps_the_secret_out_of_the_audit", async () => {
    const { handler, cookie, audit, settings } = await node();
    const { proposal } = await settings.propose({
      scope: "project",
      project: "etude",
      title: "Isolate",
      summary: "",
      lines: [
        { setting: "project.worktree.mode", to: "auto" },
        { setting: "project.agents.max_runs", to: 2 },
        { setting: "project.secrets.API_KEY", stored: "set" },
      ],
      by: { session: "km-1" },
    });
    const shown = await handler.handle(
      request("GET", `/v1/settings/proposals/${proposal.id}`, cookie),
    );
    expect(bodyOf(shown).proposal).toMatchObject({ id: proposal.id, state: "waits" });
    const missing = await handler.handle(
      request("POST", `/v1/settings/proposals/${proposal.id}/accept`, cookie, {}),
    );
    expect(missing.status).toBe(422);
    const accepted = await handler.handle(
      request("POST", `/v1/settings/proposals/${proposal.id}/accept`, cookie, {
        overrides: { "project.agents.max_runs": 4 },
        dropped: ["project.worktree.mode"],
        credentials: { "project.secrets.API_KEY": "s3cr3t-of-the-card" },
        via: "card:0198f0a2-0000-7000-8000-000000000abc",
      }),
    );
    expect(accepted.status).toBe(200);
    expect(bodyOf(accepted).proposal).toMatchObject({ state: "applied" });
    expect(String(accepted.body)).not.toContain("s3cr3t-of-the-card");
    expect(audit.join("\n")).not.toContain("s3cr3t-of-the-card");
    expect(audit.some((l) => l.includes(`accepted settings ${proposal.id} from a card`))).toBe(
      true,
    );
    const again = await handler.handle(
      request("POST", `/v1/settings/proposals/${proposal.id}/discard`, cookie, {}),
    );
    expect(again.status).toBe(400);
  });

  test("9w9e_the_proposal_route_is_not_taken_for_a_project", async () => {
    const { handler, cookie } = await node();
    const unknown = await handler.handle(
      request("GET", "/v1/settings/proposals/sp_000000000000", cookie),
    );
    expect(unknown.status).toBe(404);
    expect(bodyOf(unknown).code).toBe("not_found");
  });
});
