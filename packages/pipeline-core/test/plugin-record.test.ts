/**
 * The one record of an installed plugin (TASK-Y5R7, task 6): its codec, the node's audit of v2, the settings file of
 * version 4, the config hash of v3 and the migration of the task sources into records.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PROJECT_SETTINGS_RECORD_VERSION,
  PROJECT_SETTINGS_VERSION,
  parseProjectSettings,
  projectSettingsText,
} from "../src/node";
import {
  canonicalConfigV3,
  decodePluginRecord,
  encodePluginRecord,
  migrateNode,
  migrateTaskSources,
  PLUGIN_RECORD_CAPABILITIES,
  PLUGIN_RECORD_VERSION,
  type PluginManifest,
  type PluginRecord,
  parseFrom,
  parseManifest,
  parsePluginAudit,
  type SeenConnector,
  type SeenGrant,
  type SeenTaskSource,
} from "../src/plugins";

const FIXTURES = new URL("../../../fixtures/plugin-record-formats/", import.meta.url).pathname;
const AUDIT = new URL("./fixtures/plugin-trust/", import.meta.url).pathname;

const H = (c: string) => c.repeat(64);

const RECORD: PluginRecord = {
  v: 1,
  plugin: "jira",
  source: { from: "/plugins/jira" },
  trust: {
    trusted_at: "2026-12-18T10:00:00.000Z",
    via: { kind: "terminal" },
    version: "1.0.0",
    hashes: { tree: H("a"), manifest: H("b"), config: H("c") },
  },
  projects: { "projects/p1": { parts: { tasks: { on: true } } } },
};

describe("y5r7 the plugin record's codec", () => {
  test("y5r7_record_roundtrip_fixture", () => {
    expect(Object.keys(PLUGIN_RECORD_CAPABILITIES)).toEqual([String(PLUGIN_RECORD_VERSION)]);
    expect(existsSync(join(FIXTURES, `v${PLUGIN_RECORD_VERSION}`))).toBe(true);
    let fixtures = 0;
    for (const dir of readdirSync(FIXTURES, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      for (const file of readdirSync(join(FIXTURES, dir.name))) {
        if (!file.endsWith(".json")) continue;
        fixtures += 1;
        const text = readFileSync(join(FIXTURES, dir.name, file), "utf8");
        const read = decodePluginRecord(JSON.parse(text));
        expect(read.ok, `${dir.name}/${file}`).toBe(true);
        if (read.ok) {
          expect(`v${read.record.v}`).toBe(dir.name);
          expect(JSON.parse(encodePluginRecord(read.record))).toEqual(JSON.parse(text));
        }
      }
    }
    expect(fixtures).toBeGreaterThan(1);
    // an unknown optional field of a known v is dropped, at any level
    const later = {
      ...RECORD,
      shelf: 1,
      projects: { "projects/p1": { parts: { tasks: { on: true, why: "x" } }, pinned: true } },
    };
    expect(decodePluginRecord(later)).toEqual({ ok: true, record: RECORD });
  });

  test("y5r7_record_newer_v_says_upgrade", () => {
    const newer = decodePluginRecord({ ...RECORD, v: PLUGIN_RECORD_VERSION + 1 });
    expect(newer).toMatchObject({ ok: false, code: "NEWER_FORMAT" });
    expect(newer.ok ? "" : newer.why).toContain("upgrade kodel");
    const broken = decodePluginRecord({ ...RECORD, plugin: "Jira!" });
    expect(broken).toMatchObject({ ok: false, code: "CANNOT_READ" });
    expect(broken.ok ? "" : broken.why).toContain("plugin");
    expect(decodePluginRecord({ ...RECORD, projects: { "../x": { parts: {} } } })).toMatchObject({
      ok: false,
      code: "CANNOT_READ",
    });
  });

  test("y5r7_record_encode_refuses_unknown_field", () => {
    expect(() => encodePluginRecord({ ...RECORD, extra: 1 } as PluginRecord)).toThrow();
    const { source: _, ...noSource } = RECORD;
    expect(() => encodePluginRecord(noSource as PluginRecord)).toThrow();
    expect(() => encodePluginRecord({ ...RECORD, v: 2 })).toThrow();
  });

  test("y5r7_audit_v2_reads_v1_lines_and_its_own", () => {
    const v2 = parsePluginAudit(readFileSync(join(AUDIT, "audit-v2.jsonl"), "utf8"));
    expect(v2.map((l) => l.action)).toEqual(["migrate", "trust", "enable"]);
    expect(v2[0]?.project).toBe("projects/p_8k2");
    const v1 = parsePluginAudit(readFileSync(join(AUDIT, "audit-v1.jsonl"), "utf8"));
    expect(v1.length).toBeGreaterThan(0);
    expect(v1.every((l) => l.v === 2 && l.project === undefined)).toBe(true);
    expect(() =>
      parsePluginAudit('{"v":3,"at":"x","plugin":"p","action":"trust","by":"t"}'),
    ).toThrow(/upgrade kodel/);
  });
});

describe("y5r7 the settings file of version 4", () => {
  const plugin = { kind: "plugin:jira", prefix: "JIRA" };

  test("y5r7_settings_v4_refuses_from_in_source", () => {
    const v4 = parseProjectSettings({
      version: PROJECT_SETTINGS_RECORD_VERSION,
      tasks: { sources: [plugin] },
    });
    expect(v4.tasks.sources[1]?.from).toBeUndefined();
    // written back as read: the machine keeps the version of the file
    expect(projectSettingsText(v4)).toContain(`version: ${PROJECT_SETTINGS_RECORD_VERSION}`);
    for (const extra of [{ from: "/x" }, { options: { url: "https://x" } }]) {
      expect(() =>
        parseProjectSettings({
          version: PROJECT_SETTINGS_RECORD_VERSION,
          tasks: { sources: [{ ...plugin, ...extra }] },
        }),
      ).toThrow(/lives in the plugin's record \(Plugins\)/);
    }
    expect(() => parseProjectSettings({ version: PROJECT_SETTINGS_RECORD_VERSION + 1 })).toThrow(
      /upgrade kodel/,
    );
  });

  test("y5r7_settings_v3_read_through_migration", () => {
    // a file of version 3 keeps its source's code and options; the migration reads them, and new files stay 3
    const v3 = parseProjectSettings({
      version: PROJECT_SETTINGS_VERSION,
      tasks: { sources: [{ ...plugin, from: "/x", options: { url: "https://x" } }] },
    });
    expect(v3.tasks.sources[1]).toMatchObject({ from: "/x", options: { url: "https://x" } });
    expect(PROJECT_SETTINGS_VERSION).toBe(3);
    expect(() => parseProjectSettings({ version: 1 })).toThrow(/versions 3 and 4/);
  });
});

const manifest = (): PluginManifest =>
  parseManifest(
    JSON.stringify({
      id: "jira",
      version: "1.0.0",
      api: 2,
      entry: "plugin.ts",
      permissions: { network: [{ option: "url" }] },
      tools: [{ name: "search", description: "Search", input: { type: "object", properties: {} } }],
      options: {
        type: "object",
        properties: {
          url: { type: "string", format: "url", default: "https://jira.example.com" },
          space: { type: "string" },
        },
      },
    }),
  );

describe("y5r7 the config a record's trust pins", () => {
  test("y5r7_config_hash_v3_ignores_prefix", () => {
    const m = manifest();
    const from = parseFrom("/plugins/jira");
    const a = canonicalConfigV3(from, { url: "https://a.example.com", space: "ENG" }, m);
    // a plain option changes nothing; the linked one does, and so does another source
    expect(canonicalConfigV3(from, { url: "https://a.example.com", space: "OPS" }, m)).toBe(a);
    expect(canonicalConfigV3(from, { url: "https://b.example.com" }, m)).not.toBe(a);
    expect(
      canonicalConfigV3(parseFrom("/other/jira"), { url: "https://a.example.com" }, m),
    ).not.toBe(a);
    // the default counts as a value; no name, kind or prefix of a task source is in it
    expect(canonicalConfigV3(from, {}, m)).toContain("https://jira.example.com");
    expect(a).not.toContain("prefix");
    // a git source is pinned by its address, not its commit (the tree pins the code)
    const one = parseFrom(`git:https://x.example.com/j.git#${"1".repeat(40)}`);
    const two = parseFrom(`git:https://x.example.com/j.git#${"2".repeat(40)}`);
    expect(canonicalConfigV3(one, {}, m)).toBe(canonicalConfigV3(two, {}, m));
  });
});

type Trusted = Extract<SeenTaskSource["check"], { ok: true }>["trusted"];

const seen = (
  project: string,
  o: {
    from?: string;
    tree?: string;
    trusted?: Trusted;
    options?: Record<string, unknown>;
    hosts?: string[];
    ref?: string;
    broken?: string;
  } = {},
): SeenTaskSource => {
  const from = o.from ?? "/plugins/jira";
  return {
    project,
    plugin: "jira",
    from,
    options: o.options ?? {},
    ...(o.ref === undefined ? {} : { ref: o.ref }),
    check:
      o.broken !== undefined
        ? { ok: false, reason: o.broken, code_hosts: o.hosts ?? [] }
        : {
            ok: true,
            from,
            key: `folder:${from}`,
            tree: o.tree ?? H("a"),
            manifest: H("b"),
            version: o.tree === H("e") ? "1.1.0" : "1.0.0",
            code_hosts: o.hosts ?? [],
            trusted: o.trusted ?? {
              by: "record",
              at: "2026-12-01T00:00:00.000Z",
              via: { kind: "terminal" },
              off: [],
            },
          },
  };
};

const migrate = (sources: SeenTaskSource[]) =>
  migrateTaskSources({
    sources,
    now: "2026-12-18T00:00:00.000Z",
    configHash: (_p, from, options) => H(String(JSON.stringify({ from, options }).length % 10)),
  }).get("jira")?.record as PluginRecord;

describe("y5r7 the migration of task sources", () => {
  test("y5r7_migrate_tasks_only_project_gets_tasks_part", () => {
    const r = migrate([seen("projects/a", { options: { url: "https://a", space: "ENG" } })]);
    expect(r.projects["projects/a"]?.parts).toEqual({ tasks: { on: true } });
    expect(r.source).toEqual({ from: "/plugins/jira" });
    expect(r.options).toEqual({ url: "https://a", space: "ENG" });
    expect(r.trust?.trusted_at).toBe("2026-12-01T00:00:00.000Z");
    expect(r.migrated).toEqual({ at: "2026-12-18T00:00:00.000Z", from: ["tasks:projects/a"] });
    // a manifest that names a code host turns on `code` with `tasks`
    const code = migrate([seen("projects/a", { hosts: ["github.com"] })]);
    expect(code.projects["projects/a"]?.parts).toEqual({ tasks: { on: true }, code: { on: true } });
    expect(decodePluginRecord(JSON.parse(encodePluginRecord(r)))).toEqual({ ok: true, record: r });
  });

  test("y5r7_migrate_untrusted_source_stays_off_with_reason", () => {
    const r = migrate([
      seen("projects/a", { trusted: { by: "none", reason: "not trusted" }, hosts: ["github.com"] }),
      seen("projects/b", { broken: "a link in its folder", hosts: ["github.com"] }),
    ]);
    expect(r.trust).toBeUndefined();
    expect(r.projects["projects/a"]?.parts).toEqual({
      tasks: { on: false, reason: "not trusted" },
      code: { on: false, reason: "not trusted" },
    });
    // a part turned off is not a part absent: the code host refuses rather than falling back to the bundled one
    expect(r.projects["projects/b"]?.parts.code).toEqual({
      on: false,
      reason: "a link in its folder",
    });
  });

  test("y5r7_migrate_off_is_union", () => {
    const at = (n: number) => `2026-12-0${n}T00:00:00.000Z`;
    const r = migrate([
      seen("projects/a", {
        trusted: { by: "record", at: at(1), via: { kind: "terminal" }, off: ["exec:npm test"] },
      }),
      seen("projects/b", {
        trusted: { by: "record", at: at(2), via: { kind: "local" }, off: ["network:**"] },
      }),
    ]);
    expect(r.off).toEqual(["exec:npm test", "network:**"]);
    expect(r.trust?.via).toEqual({ kind: "local" });
  });

  test("y5r7_migrate_differing_options_go_to_projects", () => {
    const r = migrate([
      seen("projects/a", { options: { url: "https://a", space: "ENG" } }),
      seen("projects/b", { options: { url: "https://a", space: "OPS" } }),
    ]);
    expect(r.options).toEqual({ url: "https://a" });
    expect(r.projects["projects/a"]?.options).toEqual({ space: "ENG" });
    expect(r.projects["projects/b"]?.options).toEqual({ space: "OPS" });
  });

  test("y5r7_migrate_two_sources_keeps_majority_turns_other_off", () => {
    const r = migrate([
      seen("projects/a", { from: "/old/jira", tree: H("e") }),
      seen("projects/b"),
      seen("projects/c"),
    ]);
    expect(r.source.from).toBe("/plugins/jira");
    expect(r.projects["projects/b"]?.parts.tasks).toEqual({ on: true });
    expect(r.projects["projects/a"]?.parts.tasks).toEqual({
      on: false,
      reason: "the plugin came from /old/jira (1.1.0) here; turn it on to use /plugins/jira",
    });
    // equal parts: the newer trust wins
    const tie = migrate([
      seen("projects/a", {
        from: "/old/jira",
        tree: H("e"),
        trusted: {
          by: "record",
          at: "2026-12-09T00:00:00.000Z",
          via: { kind: "terminal" },
          off: [],
        },
      }),
      seen("projects/b"),
    ]);
    expect(tie.source.from).toBe("/old/jira");
  });

  test("y5r7_migrate_same_result_whatever_reader_first", () => {
    const sources = [
      seen("projects/a", { from: "/old/jira", tree: H("e"), ref: "main" }),
      seen("projects/b", { ref: "v1" }),
      seen("checkouts/0a1b2c3d4e5f", { options: { space: "X" }, ref: "v1" }),
      seen("projects/c", { trusted: { by: "none", reason: "not trusted" } }),
    ];
    const one = encodePluginRecord(migrate(sources));
    for (let i = 0; i < 6; i++) {
      const shuffled = [...sources].sort(() => (Math.random() < 0.5 ? -1 : 1));
      expect(encodePluginRecord(migrate(shuffled))).toBe(one);
    }
    expect(migrate(sources).source.ref).toBe("v1");
  });

  test("y5r7_migrate_bundled_and_accepted_need_no_trust", () => {
    const bundled = migrate([
      seen("projects/a", {
        from: "builtin:github",
        trusted: { by: "kodel" },
        hosts: ["github.com"],
      }),
    ]);
    expect(bundled.trust).toBeUndefined();
    expect(bundled.projects["projects/a"]?.parts).toEqual({
      tasks: { on: true },
      code: { on: true },
    });
    const accepted = migrate([
      seen("projects/a", {
        from: "plugin:jira@v3",
        trusted: { by: "acceptance", off: ["exec:x"] },
      }),
    ]);
    expect(accepted.trust).toBeUndefined();
    expect(accepted.off).toEqual(["exec:x"]);
  });

  test("y5r7_migrate_never_widens", () => {
    // For any mix of sources, a part is on only where its project's own source was trusted as it is now, and the
    // record's code is that source's code: nothing runs after that did not run before.
    const froms = ["/plugins/jira", "/old/jira", "builtin:github"];
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let round = 0; round < 200; round++) {
      const count = 1 + rand(5);
      const sources: SeenTaskSource[] = [];
      for (let i = 0; i < count; i++) {
        const from = froms[rand(froms.length)] as string;
        const kind = rand(4);
        sources.push(
          seen(`projects/p${i}`, {
            from,
            tree: rand(2) === 0 ? H("a") : H("e"),
            hosts: rand(2) === 0 ? ["github.com"] : [],
            ...(kind === 0
              ? { trusted: { by: "none", reason: "not trusted" } as Trusted }
              : kind === 1
                ? { broken: "broken" }
                : {}),
          }),
        );
      }
      const r = migrate(sources);
      for (const s of sources) {
        const parts = r.projects[s.project]?.parts ?? {};
        const before =
          s.check.ok && s.check.trusted.by !== "none"
            ? { code: s.check.from, tree: s.check.tree }
            : undefined;
        for (const [name, state] of Object.entries(parts)) {
          if (!state?.on) continue;
          expect(before, `${s.project} ${name}`).toBeDefined();
          expect(r.source.from).toBe(before?.code as string);
          expect(r.trust === undefined || r.trust.hashes.tree === before?.tree).toBe(true);
          if (name === "code") expect(s.check.code_hosts.length).toBeGreaterThan(0);
        }
        for (const name of ["tools", "steps"]) expect(name in parts).toBe(false);
      }
    }
  });
});

type Approved = Extract<SeenConnector["check"], { ok: true }>["approved"];

const PERSON: Approved = {
  by: "person",
  at: "2026-12-05T00:00:00.000Z",
  via: { kind: "device", device: "d1" },
};

const connector = (
  o: {
    id?: string;
    plugin?: string;
    from?: string;
    tree?: string;
    approved?: Approved;
    options?: Record<string, unknown>;
    allow?: string[];
    kinds?: boolean;
    broken?: string;
  } = {},
): SeenConnector => {
  const from = o.from ?? "/plugins/jira";
  return {
    id: o.id ?? "jira",
    ...(o.broken === undefined ? { plugin: o.plugin ?? "jira" } : {}),
    from,
    options: o.options ?? {},
    title: "Jira",
    timeout_s: 90,
    ...(o.allow === undefined ? {} : { allow: o.allow }),
    check:
      o.broken !== undefined
        ? { ok: false, reason: o.broken }
        : {
            ok: true,
            from,
            key: from.startsWith("builtin:") ? from : `folder:${from}`,
            tree: o.tree ?? H("a"),
            manifest: H("b"),
            version: o.tree === H("e") ? "1.1.0" : "1.0.0",
            kinds: o.kinds ?? true,
            approved: o.approved ?? PERSON,
          },
  };
};

const node = (
  sources: SeenTaskSource[],
  connectors: SeenConnector[],
  grants: SeenGrant[],
  more: { catalog?: string[]; manager?: string[] } = {},
) =>
  migrateNode({
    sources,
    connectors,
    grants,
    catalog: more.catalog ?? [],
    ...(more.manager === undefined ? {} : { manager: more.manager }),
    now: "2026-12-18T00:00:00.000Z",
    configHash: (_p, from, options) => H(String(JSON.stringify({ from, options }).length % 10)),
  });

describe("y5r7 the migration of the plugin connectors", () => {
  test("y5r7_migrate_grant_gives_tools_and_steps_only_with_matching_id", () => {
    const m = node(
      [seen("projects/a")],
      [connector({ allow: ["search_*", "get_*"] })],
      [
        { project: "projects/a", connector: "jira", allow: ["search_*"] },
        { project: "projects/b", connector: "jira" },
      ],
    );
    const r = m.plugins.get("jira")?.record as PluginRecord;
    expect(r.projects["projects/a"]?.parts).toEqual({
      tasks: { on: true },
      tools: { on: true, allow: ["search_*"] },
      steps: { on: true },
    });
    expect(r.projects["projects/b"]?.parts).toEqual({ tools: { on: true }, steps: { on: true } });
    expect(r.connector).toEqual({
      name: "jira",
      title: "Jira",
      timeout_s: 90,
      allow: ["search_*", "get_*"],
    });
    expect(r.migrated?.from).toEqual(["tasks:projects/a", "connector:jira"]);
    expect(m.catalogRemoved).toEqual(["jira"]);
    expect(m.grantsRemoved).toEqual({ "projects/a": ["jira"], "projects/b": ["jira"] });
    expect(m.sourcesMoved).toEqual({ "projects/a": ["jira"] });
    // a manifest with no kinds of steps gives no `steps` part
    const flat = node(
      [],
      [connector({ kinds: false })],
      [{ project: "projects/b", connector: "jira" }],
    );
    expect(flat.plugins.get("jira")?.record.projects["projects/b"]?.parts).toEqual({
      tools: { on: true },
    });
  });

  test("y5r7_migrate_renamed_connector_keeps_tool_names_and_manager_grant", () => {
    // a connector whose id is not its plugin's keeps its id as the name its tools and the manager's grant go by; its
    // plugin's kinds of steps were never served under another id, so `steps` stays absent
    const m = node(
      [],
      [connector({ id: "tracker", plugin: "jira" })],
      [{ project: "projects/a", connector: "tracker" }],
      { manager: ["tracker"] },
    );
    const r = m.plugins.get("jira")?.record as PluginRecord;
    expect(r.connector?.name).toBe("tracker");
    expect(r.projects["projects/a"]?.parts).toEqual({ tools: { on: true } });
    expect(m.catalogRemoved).toEqual(["tracker"]);
  });

  test("y5r7_migrate_connector_options_become_node_options", () => {
    // the manager on GHE stays on GHE: its connector's options are the record's own
    const ghe = { api_url: "https://ghe.acme.com/api/v3" };
    const m = node([], [connector({ options: ghe })], [], { manager: ["jira"] });
    const r = m.plugins.get("jira")?.record as PluginRecord;
    expect(r.options).toEqual(ghe);
    expect(r.trust?.trusted_at).toBe(PERSON.by === "person" ? PERSON.at : "");
    expect(r.trust?.via).toEqual({ kind: "device", device: "d1" });
    expect(r.connector?.name).toBe("jira");
    expect(r.projects).toEqual({});
  });

  test("y5r7_migrate_differing_connector_options_turn_tools_off", () => {
    const m = node(
      [
        seen("projects/a", { options: { url: "https://a" } }),
        seen("projects/b", { options: { url: "https://b" } }),
      ],
      [connector({ options: { url: "https://a" } })],
      [
        { project: "projects/a", connector: "jira" },
        { project: "projects/b", connector: "jira" },
      ],
    );
    const r = m.plugins.get("jira")?.record as PluginRecord;
    expect(r.options).toEqual({ url: "https://a" });
    expect(r.projects["projects/a"]?.parts.tools).toEqual({ on: true });
    const off = {
      on: false,
      reason: "the connector's settings differ from the task source's here: url",
    };
    expect(r.projects["projects/b"]?.parts).toEqual({
      tasks: { on: true },
      tools: off,
      steps: off,
    });
    // the task source keeps the value it had
    expect(r.projects["projects/b"]?.options).toEqual({ url: "https://b" });
  });

  test("y5r7_migrate_allow_masks_both_applied_dynamic_tools", () => {
    // the catalog's masks become the record's, the grant's the part's: both hold, no intersection is stored
    const m = node(
      [],
      [connector({ allow: ["a_*"] })],
      [{ project: "projects/a", connector: "jira", allow: ["a_b*"] }],
    );
    const r = m.plugins.get("jira")?.record as PluginRecord;
    expect(r.connector?.allow).toEqual(["a_*"]);
    expect(r.projects["projects/a"]?.parts.tools?.allow).toEqual(["a_b*"]);
  });

  test("y5r7_migrate_unapproved_connector_moves_with_tools_off", () => {
    const m = node(
      [],
      [connector({ approved: { by: "none", reason: "changed since it was approved" } })],
      [{ project: "projects/a", connector: "jira" }],
    );
    const r = m.plugins.get("jira")?.record as PluginRecord;
    expect(r.trust).toBeUndefined();
    expect(r.projects["projects/a"]?.parts.tools).toEqual({
      on: false,
      reason: "changed since it was approved",
    });
  });

  const bundledSource = (project: string): SeenTaskSource => {
    const s = seen(project, {
      from: "builtin:github",
      trusted: { by: "kodel" },
      hosts: ["github.com"],
    });
    return {
      ...s,
      plugin: "github",
      check: {
        ...(s.check as Extract<SeenTaskSource["check"], { ok: true }>),
        key: "builtin:github",
      },
    };
  };

  test("y5r7_migrate_builtin_connector_trusted_by_kodel", () => {
    const m = node(
      [bundledSource("projects/a")],
      [
        connector({
          id: "github",
          plugin: "github",
          from: "builtin:github",
          approved: { by: "kodel" },
        }),
      ],
      [{ project: "projects/a", connector: "github" }],
    );
    const r = m.plugins.get("github")?.record as PluginRecord;
    expect(r.source.from).toBe("builtin:github");
    expect(r.trust).toBeUndefined();
    expect(r.projects["projects/a"]?.parts).toEqual({
      tasks: { on: true },
      code: { on: true },
      tools: { on: true },
      steps: { on: true },
    });
  });

  test("y5r7_migrate_two_sources_keeps_majority_turns_other_off", () => {
    // the connector's code (three grants) wins over one project's other code; that project's task source stays off
    const m = node(
      [seen("projects/x", { from: "/old/jira", tree: H("e") })],
      [connector()],
      [
        { project: "projects/a", connector: "jira" },
        { project: "projects/b", connector: "jira" },
        { project: "projects/c", connector: "jira" },
      ],
    );
    const r = m.plugins.get("jira")?.record as PluginRecord;
    expect(r.source.from).toBe("/plugins/jira");
    expect(r.projects["projects/x"]?.parts.tasks).toEqual({
      on: false,
      reason: "the plugin came from /old/jira (1.1.0) here; turn it on to use /plugins/jira",
    });
    // an approved connector whose code lost stays in the catalog as it is: its grants and the manager keep it
    const lost = node(
      [seen("projects/a"), seen("projects/b"), seen("projects/c")],
      [connector({ from: "/other/jira", tree: H("e"), kinds: false })],
      [{ project: "projects/d", connector: "jira" }],
      { manager: ["jira"] },
    );
    const lr = lost.plugins.get("jira")?.record as PluginRecord;
    expect(lr.source.from).toBe("/plugins/jira");
    expect(lr.connector).toEqual({ name: "jira-plugin" });
    expect(lr.projects["projects/d"]).toBeUndefined();
    expect(lost.catalogRemoved).toEqual([]);
    expect(lost.grantsRemoved).toEqual({});
  });

  test("y5r7_migrate_second_connector_of_plugin_stays_in_catalog", () => {
    const m = node(
      [],
      [connector({ id: "jira" }), connector({ id: "jira-two" })],
      [
        { project: "projects/a", connector: "jira" },
        { project: "projects/b", connector: "jira-two" },
      ],
    );
    const r = m.plugins.get("jira")?.record as PluginRecord;
    expect(r.connector?.name).toBe("jira");
    expect(r.projects["projects/b"]).toBeUndefined();
    expect(m.catalogRemoved).toEqual(["jira"]);
    expect(m.grantsRemoved).toEqual({ "projects/a": ["jira"] });
    // a version of Develop and a plugin that cannot be read stay too
    const dev = node(
      [],
      [
        connector({ id: "jira", from: "plugin:jira@v3" }),
        connector({ id: "broken", broken: "no manifest" }),
      ],
      [{ project: "projects/a", connector: "jira" }],
    );
    expect(dev.plugins.size).toBe(0);
    expect(dev.catalogRemoved).toEqual([]);
  });

  test("y5r7_migrate_name_clash_gives_no_tools", () => {
    // the connector `jira` serves plugin `acme-jira`, and a project has a task source of plugin `jira`
    const m = node(
      [{ ...seen("projects/a"), plugin: "jira" }],
      [connector({ id: "jira", plugin: "acme-jira", from: "/plugins/acme" })],
      [{ project: "projects/b", connector: "jira" }],
      { catalog: ["jira-plugin"] },
    );
    expect(m.plugins.get("acme-jira")?.record.connector?.name).toBe("jira");
    const jira = m.plugins.get("jira")?.record as PluginRecord;
    // `jira-plugin` is an HTTP connector of the catalog: the next free name
    expect(jira.connector).toEqual({ name: "jira-plugin2" });
    expect(jira.projects["projects/a"]?.parts.tools).toBeUndefined();
    const names = [...m.plugins.values()].map((p) => p.record.connector?.name ?? p.record.plugin);
    expect(new Set(names).size).toBe(names.length);
  });

  test("y5r7_migrate_same_result_whatever_reader_first", () => {
    const sources = [
      seen("projects/a"),
      seen("projects/b", { from: "/old/jira", tree: H("e") }),
      seen("projects/c", { options: { url: "x" } }),
    ];
    const connectors = [connector(), connector({ id: "jira-two" })];
    const grants: SeenGrant[] = [
      { project: "projects/a", connector: "jira" },
      { project: "projects/d", connector: "jira" },
      { project: "projects/e", connector: "jira-two" },
    ];
    const one = node(sources, connectors, grants);
    const two = node([...sources].reverse(), [...connectors].reverse(), [...grants].reverse());
    expect(encodePluginRecord(two.plugins.get("jira")?.record as PluginRecord)).toBe(
      encodePluginRecord(one.plugins.get("jira")?.record as PluginRecord),
    );
    expect([two.catalogRemoved, two.grantsRemoved, two.sourcesMoved]).toEqual([
      one.catalogRemoved,
      one.grantsRemoved,
      one.sourcesMoved,
    ]);
  });

  test("y5r7_migrate_never_widens_tools_and_steps", () => {
    // A `tools` or `steps` part is on only where the project had a grant of an approved connector of the record's
    // code; the record's code is code that was trusted before.
    const froms = ["/plugins/jira", "/old/jira"];
    let seed = 11;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let round = 0; round < 200; round++) {
      const sources: SeenTaskSource[] = [];
      for (let i = 0; i < rand(4); i++) {
        sources.push(
          seen(`projects/p${i}`, {
            from: froms[rand(2)] as string,
            tree: rand(2) === 0 ? H("a") : H("e"),
            ...(rand(3) === 0 ? { trusted: { by: "none", reason: "not trusted" } as Trusted } : {}),
            ...(rand(2) === 0 ? { options: { url: "x" } } : {}),
          }),
        );
      }
      const c = connector({
        from: froms[rand(2)] as string,
        tree: rand(2) === 0 ? H("a") : H("e"),
        ...(rand(3) === 0 ? { approved: { by: "none", reason: "not trusted" } as Approved } : {}),
      });
      const grants: SeenGrant[] = [];
      for (let i = 0; i < 5; i++)
        if (rand(2) === 0) grants.push({ project: `projects/p${i}`, connector: "jira" });
      const m = node(sources, [c], grants);
      const r = m.plugins.get("jira")?.record as PluginRecord;
      const cc = c.check.ok ? c.check : undefined;
      for (const [project, p] of Object.entries(r.projects)) {
        for (const name of ["tools", "steps"] as const) {
          if (p.parts[name]?.on !== true) continue;
          expect(grants.some((g) => g.project === project)).toBe(true);
          expect(cc?.approved.by).not.toBe("none");
          expect(r.source.from).toBe(cc?.from as string);
          expect(r.trust?.hashes.tree).toBe(cc?.tree as string);
        }
      }
    }
  });
});
