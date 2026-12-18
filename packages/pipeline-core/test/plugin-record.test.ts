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
  migrateTaskSources,
  PLUGIN_RECORD_CAPABILITIES,
  PLUGIN_RECORD_VERSION,
  type PluginManifest,
  type PluginRecord,
  parseFrom,
  parseManifest,
  parsePluginAudit,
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
