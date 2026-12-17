/**
 * TASK-NXKZ: the routes of a task source's selection: the fields, values and count its form asks for
 * (`POST /v1/projects/{id}/source-query/fields|values|count`), the person's change of it
 * (`POST /v1/projects/{id}/sources/{source}/selection`), `kodel plugin policy` and the doctor.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pluginPlace, projectHome, readProjectSettings, removePluginSource } from "@kodel-ai/local";
import { writeGitHubCredential } from "../../local/src/github-credential";
import { detectDiskBackend } from "../../local/src/sandbox";
import { type FakeGitHub, startFakeGitHub } from "../../local/test/helpers/fake-github";
import { describe26 } from "../../local/test/helpers/node26";
import { runCli } from "../src/cli";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebRequest, type WebResponse } from "../src/web/handler";
import { nodePlugins } from "../src/web/plugins";
import { sourceOf } from "./web-source";

const HOST = "127.0.0.1:4317";
const ASSETS = { html: "<html></html>", js: "app()", css: "body{}" };
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

let fake: FakeGitHub;
let state: string;
let root: string;
beforeAll(() => {
  fake = startFakeGitHub();
});
afterAll(() => fake.stop());
beforeEach(async () => {
  fake.reset();
  state = await mkdtemp(join(tmpdir(), "kodel-nxkz-api-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-nxkz-api-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
  await writeFile(join(root, ".kodel", "config.yaml"), "");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/app.git"], {
    cwd: root,
  });
});
afterEach(async () => {
  await rm(state, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

const env = () => ({
  KODEL_STATE_DIR: state,
  KODEL_GITHUB_API: fake.url,
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  // The Node of plugins of api 2 (the bundled GitHub plugin), when the test found one.
  ...(process.env.KODEL_NODE ? { KODEL_NODE: process.env.KODEL_NODE } : {}),
});

async function setup() {
  const audit: string[] = [];
  const devices = new DeviceStore(join(state, "web"));
  const handler = createHandler({
    source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
    devices,
    assets: ASSETS,
    secureCookie: false,
    audit: (line) => audit.push(line),
    plugins: nodePlugins({
      base: state,
      env: env(),
      rootOf: async (id) => (id === "a" ? root : undefined),
    }),
  });
  const paired = await devices.redeemPairing((await devices.createPairing()).code, "phone");
  const cookie = paired?.credential ?? "";
  const call = (method: string, path: string, body?: unknown) => {
    const headers: WebRequest["headers"] = { host: HOST, cookie: `kodel_device=${cookie}` };
    if (method !== "GET") {
      headers.origin = `http://${HOST}`;
      headers["content-type"] = "application/json";
    }
    const url = new URL(path, `http://${HOST}`);
    return handler.handle({
      method,
      path: url.pathname,
      query: url.searchParams,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ip: "10.0.0.5",
      peer: "10.0.0.5",
    } as WebRequest);
  };
  return { call, audit };
}

const settingsText = async () => {
  const home = await projectHome(root, env());
  return readFile(join(home.folder, "settings.yaml"), "utf8").catch(() => "");
};

async function cli(args: string[]) {
  let out = "";
  const code = await runCli(args, {
    cwd: root,
    out: (t) => {
      out += t;
    },
    err: () => {},
    interactive: false,
    environment: env(),
    confirm: async () => true,
    select: async () => [],
    readStdin: async () => "",
  });
  return { code, out };
}

// The bundled GitHub plugin is of api 2, which runs only in the node's sandbox: where its backend does not work (Linux
// without bubblewrap) these skip and say why. The `sandbox` job of CI runs them, and there a skip is a failure.
const disk = detectDiskBackend();
if (!disk.ok) {
  const why = `the disk sandbox does not work here: ${disk.reason}`;
  if (process.env.KODEL_REQUIRE_SANDBOX === "1") throw new Error(why);
  console.log(`skipped: ${why}`);
}
const boxed = disk.ok ? describe26 : describe.skip;

boxed("nxkz the routes of a source's selection", () => {
  test("nxkz_api_fields_of_the_local_source", async () => {
    const { call } = await setup();
    const r = await call("POST", "/v1/projects/a/source-query/fields", { source: "local" });
    expect(r.status).toBe(200);
    const fields = bodyOf(r).fields as { fields: { id: string }[] };
    expect(fields.fields.map((f) => f.id)).toContain("priority");
    const values = await call("POST", "/v1/projects/a/source-query/values", {
      source: "local",
      field: "priority",
      q: "hi",
    });
    expect(bodyOf(values).values).toEqual([{ id: "high", name: "high" }]);
    // One target only.
    expect(
      (
        await call("POST", "/v1/projects/a/source-query/fields", {
          source: "local",
          draft: { kind: "plugin:github", from: "builtin:github" },
        })
      ).status,
    ).toBe(400);
  });

  test("nxkz_api_fields_for_draft_builtin_github", async () => {
    await writeGitHubCredential(state, {
      token: fake.token as string,
      login: "someone",
      scope: "repo read:org",
      set_by: "local",
      set_at: 1,
    });
    const { call } = await setup();
    const r = await call("POST", "/v1/projects/a/source-query/fields", {
      draft: { kind: "plugin:github", from: "builtin:github" },
    });
    expect(r.status).toBe(200);
    const fields = bodyOf(r).fields as { fields: { id: string }[]; me?: { id: string } };
    expect(fields.fields.map((f) => f.id)).toContain("priority");
    expect(fields.me?.id).toBe("someone");
    // Nothing of the draft is written.
    expect(await settingsText()).not.toContain("github");
  }, 30_000);

  test("nxkz_api_fields_for_untrusted_draft_refused", async () => {
    const { call } = await setup();
    const r = await call("POST", "/v1/projects/a/source-query/fields", {
      draft: { kind: "plugin:acme", from: "/tmp/acme" },
    });
    expect(r.status).toBe(409);
    expect(bodyOf(r).code).toBe("plugin_untrusted");
  });

  test("nxkz_selection_route_changes_only_select_key", async () => {
    const { call, audit } = await setup();
    const before = await readProjectSettings(await projectHome(root, env()));
    const r = await call("POST", "/v1/projects/a/sources/local/selection", {
      where: [{ field: "label", op: "none_of", values: ["design"], name: "Label" }],
      order: [{ field: "priority", dir: "desc", name: "Priority" }],
    });
    expect(r.status).toBe(200);
    expect((bodyOf(r).source as { select?: unknown }).select).toEqual({
      where: [{ field: "label", op: "none_of", values: ["design"], name: "Label" }],
      order: [{ field: "priority", dir: "desc", name: "Priority" }],
    });
    const after = await readProjectSettings(await projectHome(root, env()));
    expect({ ...after, tasks: { ...after.tasks, sources: [] } }).toEqual({
      ...before,
      tasks: { ...before.tasks, sources: [] },
    });
    expect(audit.some((l) => l.includes("changed the selection of the task source local"))).toBe(
      true,
    );
    // Shown by `kodel plugin policy`, read only.
    const shown = await cli(["plugin", "policy"]);
    expect(shown.out).toContain("filters  Label none of design");
    expect(shown.out).toContain("order    Priority desc");
    // An empty selection takes it away.
    const cleared = await call("POST", "/v1/projects/a/sources/local/selection", {});
    expect(cleared.status).toBe(200);
    expect(await settingsText()).not.toContain("select");
  });

  test("nxkz_api_selection_refused_when_it_does_not_fit_the_fields", async () => {
    const { call } = await setup();
    const unknown = await call("POST", "/v1/projects/a/sources/local/selection", {
      where: [{ field: "effort", op: "is", values: ["S"] }],
    });
    expect(unknown.status).toBe(400);
    expect(String(bodyOf(unknown).message)).toContain('"effort"');
    const me = await call("POST", "/v1/projects/a/sources/local/selection", {
      where: [{ field: "label", op: "is", values: ["@me"] }],
    });
    expect(String(bodyOf(me).message)).toContain("nobody is signed in");
    const over = await call("POST", "/v1/projects/a/sources/local/selection", {
      where: [{ field: "label", op: "like", values: ["x"] }],
    });
    expect(over.status).toBe(400);
    expect(await settingsText()).not.toContain("select");
  });

  test("nxkz_api_count_cached_per_canonical_where", async () => {
    const { call } = await setup();
    const where = [{ field: "priority", op: "any_of", values: ["high", "low"] }];
    const first = await call("POST", "/v1/projects/a/source-query/count", {
      source: "local",
      where,
    });
    expect(bodyOf(first).count).toEqual({ matched: 0, total: 0, exact: true });
    // A task made meanwhile is not counted until the kept count ages: the same conditions in another order are one.
    await cli(["task", "add", "a task", "--priority", "high"]);
    const again = await call("POST", "/v1/projects/a/source-query/count", {
      source: "local",
      where: [{ field: "priority", op: "any_of", values: ["low", "high"] }],
    });
    expect(bodyOf(again).count).toEqual({ matched: 0, total: 0, exact: true });
    const other = await call("POST", "/v1/projects/a/source-query/count", {
      source: "local",
      where: [{ field: "priority", op: "is", values: ["high"] }],
    });
    expect(bodyOf(other).count).toEqual({ matched: 1, total: 1, exact: true });
  });

  test("nxkz_plugin_rm_removes_selection", async () => {
    const { call } = await setup();
    const added = await call("POST", "/v1/projects/a/plugins", {
      folder: "builtin:github",
      select: { order: [{ field: "updated", dir: "desc" }] },
    });
    expect(added.status).toBe(200);
    expect(await settingsText()).toContain("select:");
    await removePluginSource(await pluginPlace(root, env()), "github");
    expect(await settingsText()).not.toContain("select:");
  });

  test("nxkz_api_service_reopened_after_a_change_outside_the_web", async () => {
    await writeGitHubCredential(state, {
      token: fake.token as string,
      login: "someone",
      scope: "repo read:org",
      set_by: "local",
      set_at: 1,
    });
    const { call } = await setup();
    expect(
      (await call("POST", "/v1/projects/a/plugins", { folder: "builtin:github" })).status,
    ).toBe(200);
    const asked = () => call("POST", "/v1/projects/a/source-query/fields", { source: "github" });
    expect((await asked()).status).toBe(200);
    // Removed at the command line, not through the web: the form's kept service must not answer for it any more.
    await removePluginSource(await pluginPlace(root, env()), "github");
    expect((await asked()).status).not.toBe(200);
  }, 30_000);

  test("nxkz_doctor_reports_missing_field", async () => {
    await writeGitHubCredential(state, {
      token: fake.token as string,
      login: "someone",
      scope: "repo read:org",
      set_by: "local",
      set_at: 1,
    });
    const { call } = await setup();
    // Saved while the organization had the field; the field is gone since.
    const added = await call("POST", "/v1/projects/a/plugins", {
      folder: "builtin:github",
      select: { where: [{ field: "field:99", op: "is", values: ["S"], name: "Effort" }] },
    });
    expect(added.status).toBe(200);
    const doctor = await call("GET", "/v1/projects/a/plugins/doctor");
    const report = bodyOf(doctor).doctor as {
      plugins: { id: string; problems: { kind: string; message: string }[] }[];
    };
    const github = report.plugins.find((p) => p.id === "github");
    expect(github?.problems).toContainEqual({
      kind: "select",
      message: 'the selection filters on "field:99", a field the tracker does not have',
    });
  }, 30_000);
});
