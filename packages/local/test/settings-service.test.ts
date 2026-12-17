import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  createSettingsService,
  readRegistry,
  readSourcePolicies,
  type SettingsService,
  setSourcePolicies,
  type ValueStore,
  writeProjectSettings,
} from "../src";
import { readProjectSettings } from "../src/project-settings";

let base: string;
let root: string;
let folder: string;

const home = () => ({ root, folder, file: join(folder, "settings.yaml") });

const service = (
  over: Partial<Parameters<typeof createSettingsService>[0]> = {},
): SettingsService =>
  createSettingsService({
    base,
    now: () => 1_000,
    project: async (id) => (id === "etude" ? { id, home: home() } : undefined),
    ...over,
  });

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-settings-"));
  root = join(base, "checkout");
  folder = join(base, "projects", "etude");
  await mkdir(root, { recursive: true });
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "config.yaml"),
    "# the person's notes\nversion: 1\nworktree:\n  mode: off # off for now\n",
  );
  await writeFile(join(base, "projects.yaml"), "version: 3\nprojects: []\n");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const codeOf = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
  } catch (error) {
    if (error instanceof KodelError) return error.code;
    throw error;
  }
  return "none";
};

/** Every file under the state base, read whole: a credential must be in one place only. */
async function everyFile(dir: string): Promise<{ path: string; text: string }[]> {
  const out: { path: string; text: string }[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await everyFile(path)));
    else out.push({ path, text: await readFile(path, "utf8") });
  }
  return out;
}

describe("the settings service (TASK-9W9E)", () => {
  test("9w9e_view_names_the_source_and_never_a_credential", async () => {
    const s = service();
    const views = await s.view({ scope: "project", project: "etude", section: "runs" });
    const mode = views.find((v) => v.id === "project.worktree.mode");
    expect(mode).toMatchObject({ value: "off", source: "file" });
    const uncommitted = views.find((v) => v.id === "project.pipeline.uncommitted");
    expect(uncommitted).toMatchObject({ value: "ask", source: "default" });
    await s.change({
      scope: "project",
      project: "etude",
      credentials: [{ setting: "project.secrets.API_KEY", action: "set", value: "s3cr3t-value" }],
      by: "laptop",
    });
    const [secret] = await s.view({
      scope: "project",
      project: "etude",
      ids: ["project.secrets.API_KEY"],
    });
    expect(secret).toMatchObject({ kind: "stored", stored: true });
    expect(JSON.stringify(secret)).not.toContain("s3cr3t-value");
  });

  test("9w9e_a_checkout_project_is_refused", async () => {
    expect(await codeOf(service().view({ scope: "project", project: "elsewhere" }))).toBe(
      "SETTINGS_NOT_ON_NODE",
    );
  });

  test("9w9e_project_config_keeps_its_comments_and_a_change_is_parsed_whole", async () => {
    await service().change({
      scope: "project",
      project: "etude",
      values: [{ setting: "project.worktree.mode", from: "off", to: "auto" }],
      by: "laptop",
    });
    const text = await readFile(join(folder, "config.yaml"), "utf8");
    expect(text).toContain("# the person's notes");
    expect(text).toContain("mode: auto");
  });

  test("9w9e_a_change_of_another_key_in_the_same_file_is_not_a_conflict", async () => {
    const s = service();
    await writeProjectSettings(home(), {
      ...(await readProjectSettings(home())),
      sync: { enabled: true, interval_s: 60 },
    });
    // The person saw max_open at its default; sync was changed since by someone else.
    await s.change({
      scope: "project",
      project: "etude",
      values: [{ setting: "project.agents.max_open", from: 2, to: 3 }],
      by: "laptop",
    });
    const settings = await readProjectSettings(home());
    expect(settings.agents.max_open).toBe(3);
    expect(settings.sync.enabled).toBe(true);
  });

  test("9w9e_a_changed_key_is_refused_with_its_from_and_now", async () => {
    let caught: KodelError | undefined;
    try {
      await service().change({
        scope: "project",
        project: "etude",
        values: [{ setting: "project.worktree.mode", from: "auto", to: "off" }],
        by: "laptop",
      });
    } catch (error) {
      caught = error as KodelError;
    }
    expect(caught?.code).toBe("SETTINGS_CHANGED");
    expect(caught?.details?.changed).toEqual([
      { setting: "project.worktree.mode", from: "auto", now: "off" },
    ]);
  });

  test("9w9e_docker_without_an_image_is_refused_and_with_one_is_written", async () => {
    const s = service();
    expect(
      await codeOf(
        s.change({
          scope: "node",
          values: [{ setting: "node.sandbox.mode", from: "disk", to: "docker" }],
          by: "laptop",
        }),
      ),
    ).toBe("SETTINGS_INVALID");
    await s.change({
      scope: "node",
      values: [
        { setting: "node.sandbox.mode", from: "disk", to: "docker" },
        { setting: "node.sandbox.docker.image", from: null, to: "kodel/agent:1" },
      ],
      by: "laptop",
    });
    expect((await readRegistry(base)).executor?.sandbox?.mode).toBe("docker");
  });

  test("t8k3t_a_mode_the_node_does_not_allow_is_locked_and_refused", async () => {
    const s = service({
      unavailable: async (id) =>
        id === "node.sandbox.mode"
          ? { values: ["none"], why: "not among the modes this node allows" }
          : undefined,
    });
    const views = await s.view({ scope: "node", section: "sandbox" });
    expect(views.find((v) => v.id === "node.sandbox.mode")?.unavailable?.values).toEqual(["none"]);
    let caught: KodelError | undefined;
    try {
      await s.change({
        scope: "node",
        values: [{ setting: "node.sandbox.mode", from: "disk", to: "none" }],
        by: "laptop",
      });
    } catch (error) {
      caught = error as KodelError;
    }
    expect(caught?.code).toBe("SETTINGS_INVALID");
    expect(caught?.message).toContain("not among the modes this node allows");
  });

  test("t8k3t_shared_folders_are_lists_written_to_the_registry", async () => {
    const s = service();
    await s.change({
      scope: "node",
      values: [
        { setting: "node.sandbox.read_paths", from: null, to: ["~/tools", "/opt/sdk"] },
        { setting: "node.sandbox.workspace_paths", from: null, to: ["~/caches"] },
      ],
      by: "laptop",
    });
    const sandbox = (await readRegistry(base)).executor?.sandbox;
    expect(sandbox?.read_paths).toEqual(["~/tools", "/opt/sdk"]);
    expect(sandbox?.workspace_paths).toEqual(["~/caches"]);
    expect(
      await codeOf(
        s.change({
          scope: "node",
          values: [{ setting: "node.sandbox.write_paths", from: null, to: ["relative"] }],
          by: "laptop",
        }),
      ),
    ).toBe("SETTINGS_INVALID");
  });

  test("9w9e_an_image_alone_makes_the_sandbox_block_with_its_default_mode", async () => {
    await service().change({
      scope: "node",
      values: [{ setting: "node.sandbox.docker.image", from: null, to: "kodel/agent:2" }],
      by: "laptop",
    });
    const sandbox = (await readRegistry(base)).executor?.sandbox;
    expect(sandbox?.mode).toBe("disk");
    expect(sandbox?.docker?.image).toBe("kodel/agent:2");
  });

  test("9w9e_a_value_shaped_like_a_token_is_refused_before_any_write", async () => {
    const before = await readFile(join(folder, "config.yaml"), "utf8");
    expect(
      await codeOf(
        service().change({
          scope: "project",
          project: "etude",
          values: [
            { setting: "project.worktree.mode", from: "off", to: "auto" },
            {
              setting: "project.worktree.dir",
              from: null,
              to: "/w/ghp_0123456789abcdefghijABCDEFGHIJ012345",
            },
          ],
          by: "laptop",
        }),
      ),
    ).toBe("SETTINGS_INVALID");
    expect(await readFile(join(folder, "config.yaml"), "utf8")).toBe(before);
  });

  test("9w9e_a_failure_in_a_later_store_sets_the_earlier_one_back", async () => {
    const broken: ValueStore = {
      read: async (_ctx, paths) => paths.map(() => undefined),
      write: async () => {
        throw new Error("the disk is full");
      },
    };
    // The config is written first; the settings of the machine fail; the config is set back.
    const twoStores = createSettingsService({
      base,
      now: () => 1,
      project: async (id) => (id === "etude" ? { id, home: home() } : undefined),
      values: { "project-settings": broken },
    });
    expect(
      await codeOf(
        twoStores.change({
          scope: "project",
          project: "etude",
          values: [
            { setting: "project.worktree.mode", from: "off", to: "auto" },
            { setting: "project.agents.max_open", from: null, to: 3 },
          ],
          by: "laptop",
        }),
      ),
    ).toBe("SETTINGS_WRITE_FAILED");
    expect(await readFile(join(folder, "config.yaml"), "utf8")).toContain("mode: off");
    expect(await twoStores.interrupted({ scope: "project", project: "etude" })).toBeUndefined();
  });

  test("9w9e_a_proposal_is_accepted_with_an_edit_and_a_dropped_line", async () => {
    const s = service();
    const { proposal } = await s.propose({
      scope: "project",
      project: "etude",
      title: "Isolate the runs",
      summary: "you asked",
      lines: [
        { setting: "project.worktree.mode", to: "auto" },
        { setting: "node.sandbox.mode", to: "disk" },
        { setting: "project.agents.max_open", to: 4 },
        { setting: "project.secrets.API_KEY", stored: "set" },
        { setting: "node.mcp.token", plate: true },
      ],
      by: { session: "km-1" },
    });
    // the sandbox is disk by default already: that line is not kept
    expect(proposal.lines.map((l) => l.setting)).toEqual([
      "project.worktree.mode",
      "project.agents.max_open",
      "project.secrets.API_KEY",
      "node.mcp.token",
    ]);
    const view = await s.proposal(proposal.id);
    expect(view?.groups.map((g) => g.section)).toEqual(["runs", "agents", "secrets", "mcp"]);
    expect(await codeOf(s.accept(proposal.id, { by: "laptop", dropped: [] }))).toBe(
      "SETTINGS_INVALID",
    );
    const { applied } = await s.accept(proposal.id, {
      by: "laptop",
      via: "card:0198f0a2-0000-7000-8000-000000000000",
      overrides: { "project.agents.max_open": 3 },
      dropped: ["project.worktree.mode"],
      credentials: { "project.secrets.API_KEY": "s3cr3t-value" },
    });
    expect(applied).toEqual([
      { setting: "project.agents.max_open", from: null, to: 3, edited: true, proposed: 4 },
      { setting: "project.secrets.API_KEY", stored: "set" },
    ]);
    expect((await readProjectSettings(home())).agents.max_open).toBe(3);
    expect(await readFile(join(folder, "config.yaml"), "utf8")).toContain("mode: off");
    const decided = await s.record(proposal.id);
    expect(decided?.decision).toMatchObject({
      outcome: "applied",
      edited: ["project.agents.max_open"],
      dropped: ["project.worktree.mode"],
    });
    expect(await codeOf(s.accept(proposal.id, { by: "laptop" }))).toBe("INVALID_ARGUMENTS");
    const files = await everyFile(base);
    const holders = files.filter((f) => f.text.includes("s3cr3t-value")).map((f) => f.path);
    expect(holders).toEqual([join(base, "secrets", "projects", "projects%2Fetude.json")]);
    const history = await readFile(join(base, "settings", "history.jsonl"), "utf8");
    expect(history).toContain(`"proposal":"${proposal.id}`);
    expect(history).toContain('"stored":"set"');
  });

  test("9w9e_a_proposal_refuses_a_credential_value_and_an_unknown_setting", async () => {
    const s = service();
    const propose = (lines: Parameters<SettingsService["propose"]>[0]["lines"]) =>
      s.propose({ scope: "project", project: "etude", title: "t", summary: "", lines, by: {} });
    expect(await codeOf(propose([{ setting: "project.secrets.API_KEY", to: "s3cr3t" }]))).toBe(
      "INVALID_ARGUMENTS",
    );
    expect(await codeOf(propose([{ setting: "project.nope", to: 1 }]))).toBe("INVALID_ARGUMENTS");
    expect(await codeOf(propose([{ setting: "node.sandbox.mode", to: "docker" }]))).toBe(
      "SETTINGS_INVALID",
    );
    expect(await codeOf(propose([{ setting: "project.worktree.mode", to: "off" }]))).toBe(
      "NOTHING_TO_CHANGE",
    );
  });

  test("9w9e_a_new_proposal_of_the_same_keys_replaces_the_old", async () => {
    const s = service();
    const first = await s.propose({
      scope: "project",
      project: "etude",
      title: "one",
      summary: "",
      lines: [{ setting: "project.worktree.mode", to: "auto" }],
      by: { session: "km-1" },
    });
    const second = await s.propose({
      scope: "project",
      project: "etude",
      title: "two",
      summary: "",
      lines: [{ setting: "project.worktree.mode", to: "auto" }],
      by: { session: "km-1" },
    });
    expect(second.replaced).toEqual([first.proposal.id]);
    expect((await s.record(first.proposal.id))?.decision?.outcome).toBe("replaced");
    expect((await s.proposals()).map((p) => p.id)).toEqual([second.proposal.id]);
  });

  test("9w9e_a_proposal_file_edited_by_hand_with_an_unknown_setting_shows_no_row", async () => {
    const s = service();
    const { proposal } = await s.propose({
      scope: "project",
      project: "etude",
      title: "t",
      summary: "",
      lines: [{ setting: "project.worktree.mode", to: "auto" }],
      by: {},
    });
    const file = join(base, "settings", "proposals", `${proposal.id}.json`);
    const raw = JSON.parse(await readFile(file, "utf8"));
    raw.lines.push({ kind: "value", setting: "project.storage", from: null, to: "home" });
    await writeFile(file, JSON.stringify(raw));
    const view = await s.proposal(proposal.id);
    expect(view?.groups.flatMap((g) => g.rows.map((r) => r.setting))).toEqual([
      "project.worktree.mode",
    ]);
    await s.accept(proposal.id, { by: "laptop" });
    expect(await readFile(join(folder, "config.yaml"), "utf8")).not.toContain("storage");
  });

  test("9w9e_a_value_is_kept_as_its_schema_reads_it", async () => {
    await service().change({
      scope: "node",
      values: [
        { setting: "node.sandbox.mode", from: "disk", to: "docker" },
        { setting: "node.sandbox.docker.image", from: null, to: "  kodel/agent:1  " },
      ],
      by: "laptop",
    });
    expect((await readRegistry(base)).executor?.sandbox?.docker?.image).toBe("kodel/agent:1");
  });

  test("9w9e_a_connection_that_does_not_see_every_project_gets_no_node_setting", async () => {
    const s = service();
    const views = await s.view({
      scope: "project",
      project: "etude",
      topic: "isolation",
      node: false,
    });
    expect(views.some((v) => v.id.startsWith("node."))).toBe(false);
    expect(
      await codeOf(
        s.view({ scope: "project", project: "etude", ids: ["node.autostart"], node: false }),
      ),
    ).toBe("INVALID_ARGUMENTS");
    expect(
      await codeOf(
        s.propose({
          scope: "project",
          project: "etude",
          title: "t",
          summary: "",
          lines: [{ setting: "node.sandbox.mode", to: "none" }],
          by: { access: "mcp" },
          node: false,
        }),
      ),
    ).toBe("INVALID_ARGUMENTS");
  });

  test("9w9e_mcp_clients_fill_no_more_than_their_share_of_the_waiting_proposals", async () => {
    const s = service();
    const one = (n: number) =>
      s.propose({
        scope: "project",
        project: "etude",
        title: `t${n}`,
        summary: "",
        lines: [{ setting: "project.agents.max_open", to: n + 3 }],
        by: { access: "mcp" },
      });
    for (let n = 0; n < 5; n++) await one(n);
    expect(await codeOf(one(5))).toBe("INVALID_ARGUMENTS");
    expect((await s.proposals())[0]?.by).toBe("mcp");
  });

  test("9w9e_a_proposal_of_a_project_the_node_no_longer_serves_is_still_listed", async () => {
    const s = service();
    await s.propose({
      scope: "project",
      project: "etude",
      title: "t",
      summary: "",
      lines: [{ setting: "project.worktree.mode", to: "auto" }],
      by: {},
    });
    const gone = service({ project: async () => undefined });
    const list = await gone.proposals();
    expect(list).toHaveLength(1);
    expect(list[0]?.groups[0]?.rows[0]).toMatchObject({
      setting: "project.worktree.mode",
      was: "off",
    });
  });

  test("9w9e_one_proposal_is_accepted_once_at_a_time_and_a_secret_name_is_checked", async () => {
    const s = service();
    const { proposal } = await s.propose({
      scope: "project",
      project: "etude",
      title: "t",
      summary: "",
      lines: [{ setting: "project.worktree.mode", to: "auto" }],
      by: {},
    });
    const both = await Promise.allSettled([
      s.accept(proposal.id, { by: "a" }),
      s.accept(proposal.id, { by: "b" }),
    ]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(
      await codeOf(
        s.propose({
          scope: "project",
          project: "etude",
          title: "t",
          summary: "",
          lines: [{ setting: "project.secrets.__proto__", stored: "remove" }],
          by: {},
        }),
      ),
    ).toBe("INVALID_ARGUMENTS");
  });
});

describe("task sources as settings (TASK-9W9E)", () => {
  const sources = async () => (await readProjectSettings(home())).tasks.sources;

  test("9w9e_a_bundled_tracker_is_added_with_its_policies_by_the_device", async () => {
    const s = service();
    await s.change({
      scope: "project",
      project: "etude",
      values: [
        { setting: "project.tasks.sources.github.tracker", from: null, to: "github" },
        { setting: "project.tasks.sources.github.create", from: null, to: "person" },
      ],
      by: "device 0c56ee98e718 (this machine)",
    });
    const github = (await sources()).find((x) => x.name === "github");
    expect(github).toMatchObject({ kind: "plugin:github", from: "builtin:github" });
    const policies = await readSourcePolicies(base, "projects/etude");
    expect(policies.sources["plugin:github"]?.create).toBe("person");
    expect(JSON.stringify(policies)).toContain("device 0c56ee98e718");
    const views = await s.view({ scope: "project", project: "etude", topic: "tasks" });
    expect(views.find((v) => v.id === "project.tasks.sources.github.tracker")?.value).toBe(
      "github",
    );
    expect(views.find((v) => v.id === "project.tasks.sources.local.tracker")?.value).toBe("local");
    // taken away again; the local source stays and cannot go
    await s.change({
      scope: "project",
      project: "etude",
      values: [{ setting: "project.tasks.sources.github.tracker", from: "github", to: null }],
      by: "laptop",
    });
    expect((await sources()).map((x) => x.name)).toEqual(["local"]);
    expect(
      await codeOf(
        s.change({
          scope: "project",
          project: "etude",
          values: [{ setting: "project.tasks.sources.local.tracker", from: "local", to: null }],
          by: "laptop",
        }),
      ),
    ).toBe("SETTINGS_INVALID");
  });

  test("9w9e_a_tracker_from_outside_or_a_policy_of_no_source_is_refused_before_a_write", async () => {
    const s = service();
    const before = await readFile(join(folder, "config.yaml"), "utf8");
    for (const values of [
      [{ setting: "project.tasks.sources.jira.tracker", from: null, to: "plugin:jira" }],
      [{ setting: "project.tasks.sources.jira.create", from: null, to: "agent" }],
      [{ setting: "project.tasks.sources.local.autostart", from: "off", to: "labels" }],
    ]) {
      expect(
        await codeOf(s.change({ scope: "project", project: "etude", values, by: "laptop" })),
      ).toBe("SETTINGS_INVALID");
    }
    expect(await sources()).toHaveLength(1);
    expect(await readFile(join(folder, "config.yaml"), "utf8")).toBe(before);
  });

  test("9w9e_a_proposal_connects_github_with_a_plate_and_a_hint", async () => {
    const s = service({
      hint: async (check) =>
        check === "github_ready" ? { ok: false, text: "not signed in" } : undefined,
    });
    const { proposal } = await s.propose({
      scope: "project",
      project: "etude",
      title: "GitHub issues as tasks",
      summary: "The issues of the repository as tasks.",
      lines: [
        { setting: "project.tasks.sources.github.tracker", to: "github" },
        { setting: "project.tasks.sources.github.autostart", to: "all" },
        { setting: "node.github.account", plate: true },
      ],
      by: { session: "a_1" },
    });
    const view = await s.proposal(proposal.id);
    const rows = view?.groups.flatMap((g) => g.rows) ?? [];
    expect(rows.find((r) => r.setting === "node.github.account")).toMatchObject({
      kind: "plate",
      hint: { ok: false },
    });
    expect(rows.find((r) => r.setting === "project.tasks.sources.github.autostart")?.widens).toBe(
      true,
    );
    await s.accept(proposal.id, { by: "device 0c56ee98e718 (this machine)" });
    expect((await sources()).map((x) => x.name)).toEqual(["local", "github"]);
    const policies = await readSourcePolicies(base, "projects/etude");
    expect(policies.sources["plugin:github"]?.autostart).toBe("all");
  });
});

test("9w9e_a_secret_of_the_node_is_set_in_its_own_file_and_only_said_to_be_stored", async () => {
  const s = service();
  await s.change({
    scope: "node",
    credentials: [{ setting: "node.secrets.LINEAR_TOKEN", action: "set", value: "lin-secret-1" }],
    by: "laptop",
  });
  expect(await readFile(join(base, "secrets", "node.json"), "utf8")).toContain("LINEAR_TOKEN");
  const views = await s.view({ scope: "node", ids: ["node.secrets.LINEAR_TOKEN"] });
  expect(views[0]).toMatchObject({ stored: true });
  expect(JSON.stringify(views)).not.toContain("lin-secret-1");
});

test("9w9e_a_proposal_of_the_same_conversation_in_a_later_session_replaces_the_one_before", async () => {
  const s = service();
  const line = { setting: "project.worktree.mode", to: "auto" };
  const first = await s.propose({
    scope: "project",
    project: "etude",
    title: "Own worktrees",
    summary: "",
    lines: [line],
    by: { session: "a_1", conversation: "a_1" },
  });
  // the node restarted: the conversation goes on in a session that resumes the first
  const second = await s.propose({
    scope: "project",
    project: "etude",
    title: "Own worktrees",
    summary: "",
    lines: [line],
    by: { session: "a_2", conversation: "a_1" },
  });
  expect(second.replaced).toEqual([first.proposal.id]);
  expect((await s.record(first.proposal.id))?.decision?.outcome).toBe("replaced");
});

test("9w9e_the_bundled_tracker_never_replaces_a_plugin_of_its_kind_the_person_added", async () => {
  const settings = await readProjectSettings(home());
  await writeProjectSettings(home(), {
    ...settings,
    tasks: {
      ...settings.tasks,
      sources: [
        ...settings.tasks.sources,
        {
          kind: "plugin:github",
          name: "fork",
          prefix: "FK",
          options: {},
          create: "off",
          transition: "off",
          from: join(base, "my-github-fork"),
        },
      ],
    },
  });
  expect(
    await codeOf(
      service().change({
        scope: "project",
        project: "etude",
        values: [{ setting: "project.tasks.sources.gh.tracker", from: null, to: "github" }],
        by: "laptop",
      }),
    ),
  ).toBe("SETTINGS_INVALID");
  // nor is it taken away from a card: that drops the person's trust of its code
  expect(
    await codeOf(
      service().change({
        scope: "project",
        project: "etude",
        values: [
          { setting: "project.tasks.sources.fork.tracker", from: "plugin:github", to: null },
        ],
        by: "laptop",
      }),
    ),
  ).toBe("SETTINGS_INVALID");
  expect((await readProjectSettings(home())).tasks.sources.map((s) => s.name)).toEqual([
    "local",
    "fork",
  ]);
});

test("9w9e_a_new_source_inherits_no_policies_left_by_an_earlier_one", async () => {
  await setSourcePolicies(
    base,
    "projects/etude",
    "plugin:github",
    { create: "agent", transition: "agent", autostart: "all" },
    "terminal",
    new Date(0),
  );
  await service().change({
    scope: "project",
    project: "etude",
    values: [{ setting: "project.tasks.sources.github.tracker", from: null, to: "github" }],
    by: "device 0c56ee98e718 (this machine)",
  });
  const kept = (await readSourcePolicies(base, "projects/etude")).sources["plugin:github"];
  expect(kept).toMatchObject({ create: "off", transition: "off", autostart: "off" });
});

test("9w9e_an_added_source_is_set_back_whole_when_a_later_store_fails", async () => {
  const s = service({
    credentials: {
      "project-secrets": {
        stored: async (_ctx, names) => names.map(() => false),
        store: async () => {
          throw new Error("disk full");
        },
      },
    },
  });
  const code = await codeOf(
    s.change({
      scope: "project",
      project: "etude",
      values: [
        { setting: "project.tasks.sources.github.tracker", from: null, to: "github" },
        { setting: "project.tasks.sources.github.create", from: null, to: "agent" },
      ],
      credentials: [{ setting: "project.secrets.API_KEY", action: "set", value: "v-123456" }],
      by: "laptop",
    }),
  );
  expect(code).toBe("SETTINGS_WRITE_FAILED");
  expect((await readProjectSettings(home())).tasks.sources.map((x) => x.name)).toEqual(["local"]);
  expect(
    (await readSourcePolicies(base, "projects/etude")).sources["plugin:github"],
  ).toBeUndefined();
  expect(await s.interrupted({ scope: "project", project: "etude" })).toBeUndefined();
});

test("9w9e_a_source_is_added_and_made_where_new_tasks_go_in_one_change", async () => {
  await service().change({
    scope: "project",
    project: "etude",
    values: [
      { setting: "project.tasks.sources.github.tracker", from: null, to: "github" },
      { setting: "project.tasks.default_create", from: "local", to: "github" },
    ],
    by: "laptop",
  });
  expect((await readProjectSettings(home())).tasks.default_create).toBe("github");
});

test("9w9e_a_proposal_for_another_project_replaces_nothing", async () => {
  const other = join(base, "projects", "other");
  await mkdir(other, { recursive: true });
  await writeFile(join(other, "config.yaml"), "version: 1\nworktree:\n  mode: off\n");
  const s = service({
    project: async (id) =>
      id === "etude"
        ? { id, home: home() }
        : id === "other"
          ? { id, home: { root, folder: other, file: join(other, "settings.yaml") } }
          : undefined,
  });
  const lines = [{ setting: "project.worktree.mode", to: "auto" }];
  const by = { session: "a_1", conversation: "a_1" };
  const first = await s.propose({
    scope: "project",
    project: "etude",
    title: "A",
    summary: "",
    lines,
    by,
  });
  const second = await s.propose({
    scope: "project",
    project: "other",
    title: "B",
    summary: "",
    lines,
    by,
  });
  expect(second.replaced).toEqual([]);
  expect((await s.record(first.proposal.id))?.decision).toBeUndefined();
});
