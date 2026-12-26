/** Plugin api 2, part 4: trust pins the commit, the person grants and narrows, updates with a tick, revokes. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KodelError } from "@kodel-ai/pipeline-core";
import {
  addPluginSource,
  applyPluginUpdate,
  ConnectorStore,
  checkPluginUpdate,
  connectorPluginOf,
  type PluginPlace,
  PluginProcessPool,
  pluginPlace,
  pluginStatuses,
  readProjectSettings,
  removePluginSource,
  setPluginOptions,
  setPluginPermissions,
  TrustGuard,
  trustPluginSource,
  untrustPluginSource,
} from "../src";
import type { PluginProcess } from "../src/plugins/process";
import { trackerSource, writePlugin } from "./helpers/plugins";

let state: string;
let root: string;
let repo: string;
let place: PluginPlace;
const env = () => ({ ...process.env, KODEL_STATE_DIR: state });
const NOW = new Date("2026-12-16T10:00:00Z");
const ID = "weather";

const manifestV2 = (version: string, permissions: Record<string, unknown>) => ({
  version,
  api: 1,
  permissions,
  options: {
    type: "object",
    properties: {
      api_url: { type: "string" },
      space: { type: "string" },
      token: { type: "string", secret: true },
    },
  },
});

const g = (...a: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], {
    cwd: repo,
    encoding: "utf8",
  });

/** Write the plugin at `version` with `permissions`, commit it and tag it. */
function release(version: string, permissions: Record<string, unknown>, tag = `v${version}`) {
  writePlugin(
    repo,
    ID,
    trackerSource("return { tasks: [], truncated: false, problems: [] };"),
    manifestV2(version, permissions),
  );
  g("add", ".");
  g("commit", "-q", "--allow-empty", "-m", version);
  g("tag", "-f", tag);
  return g("rev-parse", "HEAD").trim();
}

async function failure(work: Promise<unknown>): Promise<KodelError> {
  try {
    await work;
  } catch (e) {
    return e as KodelError;
  }
  throw new Error("did not fail");
}

beforeAll(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-papi4-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-papi4-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
  repo = await mkdtemp(join(tmpdir(), "kodel-papi4-repo-"));
  g("init", "-q", "-b", "main");
  release("1.0.0", {
    network: ["api.weather.example.com", { option: "api_url" }],
    exec: ["semgrep scan **"],
  });
  place = await pluginPlace(root, env());
});
afterAll(async () => {
  for (const d of [state, root, repo]) await rm(d, { recursive: true, force: true });
});

const status = async () => {
  const s = (await pluginStatuses(place)).find((x) => x.id === ID);
  if (s === undefined) throw new Error("no status");
  return s;
};

describe("papi4 trust", () => {
  test("papi4_options_set_before_trust_except_network_links", async () => {
    const added = await addPluginSource(place, {
      git: { url: repo, ref: "v1.0.0" },
      prefix: "WX",
      options: { space: "ENG", api_url: "https://a.example.com" },
    });
    expect(added.state).toBe("untrusted");
    // The commit is pinned, not the tag.
    expect(added.from).toMatch(/#[0-9a-f]{40}$/);
    await trustPluginSource(place, ID, { kind: "terminal" }, NOW);
    expect((await status()).state).toBe("trusted");
    // A plain option changes after the trust without touching it.
    await setPluginOptions(place, ID, { space: "OPS", api_url: "https://a.example.com" });
    expect((await status()).state).toBe("trusted");
    // The option the network links to asks for the person's trust again.
    await setPluginOptions(place, ID, { space: "OPS", api_url: "https://b.example.com" });
    const s = await status();
    expect(s.state).toBe("changed");
    expect(s.changed).toEqual(["config"]);
    await trustPluginSource(place, ID, { kind: "terminal" }, NOW);
    expect((await status()).state).toBe("trusted");
  });

  test("papi4_person_narrows_permissions_and_what_runs_has_them_off", async () => {
    const before = await status();
    expect(before.permissions?.map((l) => l.key)).toEqual([
      "network:api.weather.example.com",
      "network:option:api_url",
      "exec:semgrep scan **",
      "secret:token",
    ]);
    const after = await setPluginPermissions(
      place,
      ID,
      ["exec:semgrep scan **"],
      { kind: "device", device: "d_1" },
      NOW,
    );
    expect(after.permissions?.find((l) => l.key === "exec:semgrep scan **")?.off).toBe(true);
    expect(after.state).toBe("trusted");
    // What runs is the granted manifest: the command is not declared for it.
    const entry = (await readProjectSettings(place.home)).tasks.sources.find(
      (x) => x.kind === `plugin:${ID}`,
    );
    const prepared = await place.store.prepare(place.project, ID, {
      ...(entry as unknown as { kind: string; from: string }),
    });
    expect(prepared.manifest.permissions?.exec).toEqual([]);
    // A key the plugin does not ask for is refused.
    const e = await failure(
      setPluginPermissions(place, ID, ["exec:rm -rf /"], { kind: "terminal" }, NOW),
    );
    expect(e.code).toBe("INVALID_ARGUMENTS");
  });

  test("papi4_update_grants_only_the_added_permissions_ticked", async () => {
    release("1.1.0", {
      network: ["api.weather.example.com", { option: "api_url" }, "files.weather.example.com"],
      exec: ["semgrep scan **", "npm run lint"],
      push: true,
    });
    const offered = await checkPluginUpdate(place, ID, undefined, NOW);
    // Nothing changed yet: the update is offered, not taken.
    expect(offered.state).toBe("trusted");
    expect(offered.summary?.version).toBe("1.0.0");
    expect(offered.update?.version).toBe("1.1.0");
    expect(offered.update?.grown.map((l) => l.key)).toEqual([
      "network:files.weather.example.com",
      "exec:npm run lint",
      "push",
    ]);
    // An update other than the one shown is refused.
    const stale = await failure(
      applyPluginUpdate(place, ID, { version: "1.2.0", allow: [] }, { kind: "terminal" }, NOW),
    );
    expect(stale.code).toBe("PLUGIN_UNTRUSTED");
    // A permission it does not add cannot be allowed through it.
    const stray = await failure(
      applyPluginUpdate(
        place,
        ID,
        { version: "1.1.0", allow: ["network:**"] },
        { kind: "terminal" },
        NOW,
      ),
    );
    expect(stray.code).toBe("INVALID_ARGUMENTS");
    const updated = await applyPluginUpdate(
      place,
      ID,
      {
        version: "1.1.0",
        ...(offered.update?.commit === undefined ? {} : { commit: offered.update.commit }),
        allow: ["network:files.weather.example.com"],
      },
      { kind: "local" },
      NOW,
    );
    expect(updated.state).toBe("trusted");
    expect(updated.summary?.version).toBe("1.1.0");
    expect(updated.update).toBeUndefined();
    // The person's cut carries over; what they did not tick stays off.
    expect(
      updated.permissions
        ?.filter((l) => l.off)
        .map((l) => l.key)
        .sort(),
    ).toEqual(["exec:npm run lint", "exec:semgrep scan **", "push"]);
    expect(
      updated.permissions?.find((l) => l.key === "network:files.weather.example.com")?.off,
    ).toBeUndefined();
    // The trust pins the new commit.
    expect(updated.record?.from).toBe(updated.from);
  });

  test("papi4_a_rewritten_tag_is_a_warning_not_an_update", async () => {
    // The tag of the version in use now names another commit, and there is no newer tag.
    writeFileSync(join(repo, "extra.txt"), "x");
    g("add", ".");
    g("commit", "-q", "-m", "retag");
    g("tag", "-f", "v1.1.0");
    const s = await checkPluginUpdate(place, ID, undefined, NOW);
    expect(s.update?.retagged).toBe(true);
    const e = await failure(
      applyPluginUpdate(place, ID, { version: "1.1.0", allow: [] }, { kind: "terminal" }, NOW),
    );
    expect(e.code).toBe("INVALID_ARGUMENTS");
  });

  test("papi4_revoking_trust_stops_what_runs_under_it", async () => {
    const record = await place.store.readTrust(place.project, ID);
    if (record === undefined) throw new Error("not trusted");
    const guard = new TrustGuard(place.store, place.project, ID, record, 10);
    let stops = 0;
    let reloads = 0;
    const hooks = {
      stop: () => {
        stops++;
      },
      reload: async () => {
        reloads++;
        const now = await place.store.readTrust(place.project, ID);
        if (now === undefined) throw new Error("gone");
        return now;
      },
    };
    await guard.check(hooks);
    expect(stops).toBe(0);
    // The person changes the grant: the process stops and the next call runs under the new record, not refused.
    await setPluginPermissions(place, ID, ["push"], { kind: "terminal" }, NOW);
    await guard.check(hooks);
    expect([stops, reloads]).toEqual([1, 1]);
    await guard.check(hooks);
    expect(stops).toBe(1);
    // The trust is taken away: this call and every later one are refused.
    await untrustPluginSource(place, ID, "device d_2", NOW);
    const e = await failure(guard.check(hooks));
    expect(e.code).toBe("PLUGIN_UNTRUSTED");
    expect((await failure(guard.check(hooks))).code).toBe("PLUGIN_UNTRUSTED");
    expect(stops).toBe(2);
    // A process held while it lives is stopped by the watch, without a call.
    const guard2 = new TrustGuard(place.store, place.project, ID, record, 10);
    let stopped = false;
    guard2.watch(() => {
      stopped = true;
    });
    await new Promise((r) => setTimeout(r, 60));
    guard2.halt();
    expect(stopped).toBe(true);
  });

  test("papi4_every_trust_decision_is_in_the_audit", async () => {
    await trustPluginSource(place, ID, { kind: "terminal" }, NOW);
    await removePluginSource(place, ID, "local", NOW);
    const lines = await place.store.readAudit(place.project, ID);
    expect(lines.map((l) => `${l.action} ${l.by}`)).toEqual([
      "trust terminal",
      "trust terminal",
      "grant device d_1",
      "update local",
      "grant terminal",
      "untrust device d_2",
      "trust terminal",
      "remove local",
    ]);
    const update = lines.find((l) => l.action === "update");
    expect(update?.allowed).toEqual(["network:files.weather.example.com"]);
    expect(update?.withheld).toEqual(["exec:npm run lint", "push"]);
    // The settings' option values are never in the audit: the lines name permissions, versions and code hashes only.
    expect(JSON.stringify(lines)).not.toContain("https://b.example.com");
  });
});

describe("papi4 a plugin that follows a branch", () => {
  test("papi4_a_branch_is_followed_by_its_commits_not_by_the_version_tag", async () => {
    const head = g("rev-parse", "HEAD").trim();
    const added = await addPluginSource(place, {
      git: { url: repo, ref: "main" },
      prefix: "WX",
      options: { api_url: "https://b.example.com" },
    });
    expect(added.from.endsWith(head)).toBe(true);
    await trustPluginSource(place, ID, { kind: "terminal" }, NOW);
    // Nothing new on the branch, though the tag of its version (v1.1.0) names this very commit: no update, no warning.
    expect((await checkPluginUpdate(place, ID, undefined, NOW)).update).toBeUndefined();
    // A new commit of the branch, the version unchanged: an update, said to change the code without a new version.
    writeFileSync(join(repo, "more.txt"), "y");
    g("add", ".");
    g("commit", "-q", "-m", "more");
    const s = await checkPluginUpdate(place, ID, undefined, NOW);
    expect(s.update?.retagged).toBeUndefined();
    expect(s.update?.commit).toBe(g("rev-parse", "HEAD").trim());
    expect(s.update?.changes[0]).toBe("The code changed without a new version");
    await removePluginSource(place, ID, "terminal", NOW);
  });
});

describe("papi4 the pool and revocation", () => {
  const fakeProc = () => {
    let killed = "";
    const proc = {
      alive: true,
      async start() {},
      async stop() {},
      kill(reason: string) {
        killed = reason;
        proc.alive = false;
      },
    };
    return { proc: proc as unknown as PluginProcess, killed: () => killed };
  };

  test("papi4_pool_refuses_a_start_after_revoke_and_kills_live_processes", async () => {
    const pool = new PluginProcessPool({ watchMs: 10 });
    let valid = true;
    const key = { plugin: "p", project: "x", fingerprint: "f", valid: async () => valid };
    const first = fakeProc();
    await pool.use(
      key,
      () => first.proc,
      async () => "ok",
    );
    expect(pool.size).toBe(1);
    valid = false;
    await new Promise((r) => setTimeout(r, 60));
    // The live process was killed by the watch, without a call.
    expect(first.killed()).toContain("trust");
    expect(pool.size).toBe(0);
    let made = 0;
    const e = await failure(
      pool.use(
        key,
        () => {
          made++;
          return fakeProc().proc;
        },
        async () => "ok",
      ),
    );
    expect(e.code).toBe("PLUGIN_UNTRUSTED");
    expect(made).toBe(0);
  });

  test("papi4_pool_closes_a_removed_plugins_processes_at_once", async () => {
    const pool = new PluginProcessPool();
    const a = fakeProc();
    const b = fakeProc();
    await pool.use(
      { plugin: "p", project: "x", fingerprint: "f" },
      () => a.proc,
      async () => 1,
    );
    await pool.use(
      { plugin: "p", project: "y", fingerprint: "f" },
      () => b.proc,
      async () => 1,
    );
    await pool.close("p", "x", { revoked: true });
    expect(a.killed()).not.toBe("");
    expect(b.killed()).toBe("");
    expect(pool.size).toBe(1);
    await pool.close("p", undefined, { revoked: true });
    expect(b.killed()).not.toBe("");
  });
});

describe("papi4 a connector's plugin has its secrets", () => {
  test("papi4_connector_plugin_found_by_its_manifest_id", async () => {
    const folder = await mkdtemp(join(tmpdir(), "kodel-papi4-conn-"));
    try {
      writePlugin(folder, "radar", "export default {};", {
        api: 1,
        version: "1.0.0",
        tasks: undefined,
        permissions: { network: ["api.radar.example.com"] },
        options: {
          type: "object",
          properties: { key: { type: "string", secret: true } },
          required: ["key"],
        },
        tools: [{ name: "scan", description: "Scan", input: { type: "object", properties: {} } }],
      });
      const store = new ConnectorStore(state);
      const entry = { transport: { kind: "plugin" as const, from: folder } };
      await store.put("radar", entry as never);
      expect(await connectorPluginOf(state, "nothing")).toBeUndefined();
      // Not approved: its secrets are not given to it.
      expect((await failure(connectorPluginOf(state, "radar"))).code).toBe("PLUGIN_UNTRUSTED");
      const config = await store.configHash("radar", entry as never);
      await store.approve("radar", { config, tools: [] }, { kind: "terminal" }, NOW);
      const found = await connectorPluginOf(state, "radar");
      expect(found?.manifest.id).toBe("radar");
      expect(found?.source).toBe(`folder:${folder}`);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});
