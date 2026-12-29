/** TASK-PC62: the plugins section of a project's settings works out its form without drawing (`packages/ui`). */
import { describe, expect, test } from "bun:test";
import type {
  CatalogCardView,
  PluginOptionsSchema,
  PluginView,
  ProjectSettings,
} from "@kodel-ai/node-client";
import type { CatalogPlugin, CatalogVersion } from "@kodel-ai/pipeline-core/registry";
import { shownKey } from "@kodel-ai/pipeline-core/registry";
import {
  appearsIn,
  authorOf,
  BUILTIN_BROWSER_CARD,
  BUILTIN_GITHUB_CARD,
  browseList,
  canLines,
  cardAction,
  catalogBanner,
  installBlocker,
  installBodyOf,
  needsKodel,
  needsRiskTick,
  offlineReason,
  type PlaqueState,
  permissionRows,
  plaqueOptions,
  versionDate,
} from "../../ui/src/catalog-model";
import {
  agentMay,
  agentPolicy,
  NEW_SOURCE_POLICY,
  optionLabel,
  optionsFromInputs,
  optionText,
  problemText,
  readOnly,
  sourceBadge,
  sourceOrigin,
  sourceTitle,
  summaryLines,
} from "../../ui/src/plugins-model";
import { changeOf, draftOf } from "../../ui/src/settings-model";
import { hashOf, pluginsHash, targetOf } from "../../ui/src/workspace-model";

const schema: PluginOptionsSchema = {
  type: "object",
  properties: {
    base_url: { type: "string" },
    components: { type: "array", items: { type: "string" } },
    limit: { type: "integer" },
    strict: { type: "boolean" },
  },
  required: ["base_url"],
};

describe("plugins in the window", () => {
  test("pc62_options_form_types_values_by_the_schema", () => {
    expect(
      optionsFromInputs(
        schema,
        { base_url: " https://x ", components: "Backend, API,", limit: "20" },
        { strict: true },
      ),
    ).toEqual({ base_url: "https://x", components: ["Backend", "API"], limit: 20, strict: true });
    expect(optionsFromInputs(schema, { limit: "" }, {})).toEqual({});
    expect(optionText(["a", "b"])).toBe("a, b");
  });

  test("pc62_summary_lines_name_what_the_plugin_reads_and_receives", () => {
    const lines = Object.fromEntries(
      summaryLines({
        plugin: "acme",
        version: "0.1.0",
        from: "git:x#y",
        surfaces: ["tasks"],
        capabilities: ["comments"],
        talks_to: ["tracker.example.com"],
        receives: ["run ids"],
        options: { space: "ENG" },
        source: { prefix: "ACM", create: "off" },
        hashes: { tree: "a".repeat(64), manifest: "b".repeat(64), config: "c".repeat(64) },
        files: 2,
        bytes: 2048,
      }),
    );
    expect(lines.Reads).toBeUndefined();
    expect(lines["Talks to"]).toBe("tracker.example.com");
    expect(lines.Source).toBe("prefix: ACM · create: off");
  });

  test("pc62_saving_settings_keeps_a_plugin_source_whole", () => {
    const saved: ProjectSettings = {
      tasks: {
        store: "home",
        sources: [
          { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
          {
            kind: "plugin:acme",
            name: "acme",
            prefix: "ACM",
            options: { space: "ENG" },
            create: "off",
            transition: "off",
            from: "git:x#y",
          },
        ],
        default_create: "local",
      },
      agents: { max_open: 1, max_parallel: 8 },
      pipelines: { store: "home" as const, chosen: false },
    };
    const change = changeOf(saved, { ...draftOf(saved), prefix: "KDL" });
    expect(change.sources?.[1]).toMatchObject({ from: "git:x#y" });
  });
});

describe("ui_rules task source cards", () => {
  const github = {
    id: "github",
    source: "github",
    from: "builtin:github",
    state: "trusted",
  } as PluginView;
  const acme = {
    id: "acme",
    source: "acme",
    from: "git:https://git.example.com/tools/acme.git//plugin#4f2a9c1e0b7d",
    state: "untrusted",
    summary: { version: "1.2.0", source: { prefix: "ACM" } },
  } as unknown as PluginView;

  test("ui_rules_option_keys_read_as_words", () => {
    expect(optionLabel("api_url")).toBe("API URL");
    expect(optionLabel("web_host")).toBe("Web host");
    expect(optionLabel("closedStates")).toBe("Closed states");
  });

  test("ui_rules_a_source_is_named_and_placed_in_words", () => {
    expect(sourceTitle({ name: "local", kind: "local" })).toBe("Kodel tasks");
    expect(sourceTitle({ name: "github", kind: "plugin:github" }, github)).toBe("GitHub issues");
    expect(sourceTitle({ name: "acme", kind: "plugin:acme" }, acme)).toBe("acme");
    expect(sourceOrigin({ name: "acme", kind: "plugin:acme" }, acme)).toBe(
      "Plugin acme 1.2.0 from https://git.example.com/tools/acme.git at 4f2a9c1 · keys ACM-12",
    );
  });

  test("ui_rules_the_badge_says_whether_it_works", () => {
    expect(sourceBadge(undefined, undefined).tone).toBe("ok");
    expect(sourceBadge(acme, undefined)).toEqual({ text: "Off · needs your review", tone: "wait" });
    expect(
      sourceBadge(github, {
        id: "github",
        source: "github",
        state: "trusted",
        ok: false,
        problems: [{ kind: "verify", message: "401" }],
      }).tone,
    ).toBe("bad");
  });

  test("ui_rules_a_refused_github_sign_in_reads_as_what_to_do", () => {
    expect(
      problemText(
        "GitHub answered 401 to GET /repos/a/b: Bad credentials; the node's GitHub sign-in is not accepted: connect GitHub again",
      ),
    ).toMatch(/^GitHub no longer accepts the node's sign-in/);
    expect(problemText("the space is not found")).toBe("the space is not found");
  });

  test("ui_rules_a_right_is_what_the_agent_may_and_read_only_locks_both", () => {
    expect(agentMay("agent")).toBe(true);
    expect(agentMay("person")).toBe(false);
    expect(agentMay("off")).toBe(false);
    expect(agentPolicy(true)).toBe("agent");
    expect(agentPolicy(false)).toBe("person");
    // G-16: a tracker just added gives the agent nothing; the person still moves its tasks on the board.
    expect(NEW_SOURCE_POLICY).toBe("person");
    expect(agentMay(NEW_SOURCE_POLICY)).toBe(false);
    expect(readOnly("off", "off")).toBe(true);
    expect(readOnly("off", "person")).toBe(false);
  });
});

// ── the plugin catalog's Browse (TASK-Y5R7, task 3) ─────────────────────────────────────────────────────────────────

const card = (over: Partial<CatalogCardView> = {}): CatalogCardView => ({
  id: "jira",
  title: "Jira",
  description: "Tasks from Jira next to your local ones.",
  author: "Kodel",
  official: true,
  repository: "https://github.com/kodelai/kodel-jira",
  license: "Apache-2.0",
  categories: ["tasks"],
  keywords: ["atlassian"],
  icon: `a/${"1".repeat(64)}.png`,
  latest: "1.2.0",
  requires_kodel: "0.4",
  can: { tasks: true },
  published_at: "2026-12-09",
  ...over,
});
const NOW = Date.parse("2026-12-18T10:00:00Z");
const ctx = { kodel: "0.4.2", state: "fresh" as const, now: NOW };

describe("y5r7 browse", () => {
  test("y5r7_card_action_by_state", () => {
    expect(cardAction(card(), ctx)).toEqual({ kind: "install", text: "Install" });
    expect(cardAction(card(), { ...ctx, installed: {} })).toEqual({
      kind: "installed",
      text: "Installed",
    });
    expect(cardAction(card(), { ...ctx, installed: { update: true } }).kind).toBe("update");
    // GitHub comes with Kodel: it is added to the open project's Task sources.
    expect(cardAction(BUILTIN_GITHUB_CARD, { ...ctx, project: "etude" })).toEqual({
      kind: "add",
      text: "Add to project",
    });
    expect(cardAction(BUILTIN_GITHUB_CARD, ctx)).toMatchObject({
      disabled: "Open a project first",
    });
    expect(cardAction(BUILTIN_GITHUB_CARD, { ...ctx, installed: {} }).kind).toBe("installed");
    // The browser is installed on the node from its card, with no project open and offline alike.
    expect(cardAction(BUILTIN_BROWSER_CARD, ctx)).toEqual({ kind: "install", text: "Install" });
    expect(cardAction(BUILTIN_BROWSER_CARD, { ...ctx, installed: {} }).kind).toBe("installed");
  });

  test("y5r7_needs_newer_kodel_by_compare", () => {
    expect(cardAction(card({ requires_kodel: "0.5" }), ctx)).toEqual({
      kind: "needs",
      text: "Needs Kodel 0.5",
    });
    // A beta counts as its release, as compareKodelVersions reads it; an older or equal one installs.
    expect(needsKodel(card({ requires_kodel: "0.5" }), "0.5.0-beta.2")).toBeUndefined();
    expect(needsKodel(card({ requires_kodel: "0.4" }), "0.4.0")).toBeUndefined();
    expect(needsKodel(card({ requires_kodel: "1.0.1" }), "1.0.0")).toBe("1.0.1");
    expect(needsKodel(card({ requires_kodel: undefined }), "0.1.0")).toBeUndefined();
  });

  test("y5r7_offline_disables_install_with_reason", () => {
    const stale = { ...ctx, state: "stale" as const, copyAt: "2026-12-15T09:00:00Z" };
    expect(cardAction(card(), stale)).toEqual({
      kind: "install",
      text: "Install",
      disabled: "No connection: this is the catalog from 3 days ago",
    });
    expect(catalogBanner({ state: "stale", copy_at: "2026-12-15T09:00:00Z" }, NOW)?.text).toBe(
      "No connection: this is the catalog from 3 days ago. You can read it; installing needs the network.",
    );
    expect(catalogBanner({ state: "none" }, NOW)).toEqual({
      tone: "bad",
      text: "Kodel cannot reach the plugin catalog. You can still add a plugin by its git URL.",
    });
    expect(catalogBanner({ state: "fresh", copy_at: "2026-12-18T09:00:00Z" }, NOW)).toBeUndefined();
    expect(offlineReason("needs_upgrade", undefined, NOW)).toBe(
      "The plugin catalog needs a newer Kodel",
    );
  });

  test("y5r7_author_only_for_community", () => {
    expect(authorOf(card())).toBeUndefined();
    expect(authorOf(card({ official: false, author: "Jane Doe" }))).toBe("Jane Doe");
    expect(authorOf(card({ official: false, author: undefined }))).toBeUndefined();
  });

  test("y5r7_filter_by_text_and_group", () => {
    const cards = [
      card(),
      card({
        id: "semgrep",
        title: "Semgrep checks",
        description: "Runs semgrep on a run's changes.",
        official: false,
        author: "Jane Doe",
        keywords: ["security"],
      }),
      card({ id: "sentry", title: "Sentry", description: "Errors for agents.", keywords: [] }),
    ];
    const all = browseList(cards, { query: "", group: "all" });
    expect(all.grouped).toBe(true);
    // What comes with Kodel first among By Kodel (GitHub, then the browser), the rest by title.
    expect(all.kodel.map((c) => c.id)).toEqual(["github", "browser", "jira", "sentry"]);
    expect(all.community.map((c) => c.id)).toEqual(["semgrep"]);
    expect(browseList(cards, { query: "", group: "community" }).all.map((c) => c.id)).toEqual([
      "semgrep",
    ]);
    expect(browseList(cards, { query: "", group: "kodel" }).grouped).toBe(false);
    // The title, the description, the keywords and the author are searched, case aside.
    const found = (query: string) =>
      browseList(cards, { query, group: "all" }).all.map((c) => c.id);
    expect(found("SECURITY")).toEqual(["semgrep"]);
    expect(found("jane")).toEqual(["semgrep"]);
    expect(found("atlassian")).toEqual(["jira"]);
    expect(found("pull requests")).toEqual(["github"]);
    expect(found("nothing like it")).toEqual([]);
    expect(browseList(cards, { query: "errors", group: "all" }).grouped).toBe(false);
  });

  test("y5r7_what_it_can_do_and_permissions_in_words", () => {
    expect(canLines("sentry", { tools: ["issues", "events"] })).toEqual([
      "2 tools for agents: sentry__issues, sentry__events",
    ]);
    expect(canLines("semgrep", { steps: ["fix"], checks: ["scan"] })).toEqual([
      "Pipeline step: semgrep.fix",
      "Check: semgrep.scan",
    ]);
    const rows = permissionRows([
      { key: "read:**", kind: "read", text: "Reads the code of runs", risk: "normal" },
      { key: "exec:x", kind: "exec", text: "Runs code of the repository: x", risk: "high" },
    ]);
    expect(rows.map((r) => r.risky)).toEqual([true, false]);
    expect(versionDate("2026-12-09")).toBe("Dec 9, 2026");
  });

  test("y5r7_plugins_tabs_have_addresses", () => {
    expect(targetOf("#/plugins")).toEqual({ route: { kind: "plugins" } });
    expect(targetOf("#/plugins/browse")).toEqual({ route: { kind: "plugins", tab: "browse" } });
    expect(targetOf("#/plugins/develop")).toEqual({ route: { kind: "plugins", tab: "develop" } });
    expect(targetOf("#/plugins/installed")).toEqual({
      route: { kind: "plugins", tab: "installed" },
    });
    expect(hashOf({ kind: "plugins", tab: "develop" })).toBe("#/plugins/develop");
    expect(pluginsHash()).toBe("#/plugins");
  });
});

describe("y5r7 the plaque of Install", () => {
  const version = (over: Partial<CatalogVersion> = {}): CatalogVersion => ({
    version: "1.2.0",
    commit: "a".repeat(40),
    tree: "b".repeat(64),
    published_at: "2026-12-09",
    permissions: [
      { key: "network:{url}", kind: "network", text: "Talks to the Jira address", risk: "normal" },
    ],
    secrets: ["token"],
    options: [
      { name: "url", title: "Jira address", required: true, network: true, scope: "node" },
      { name: "space", scope: "project" },
    ],
    can: { tasks: true, tools: ["search"] },
    ...over,
  });
  const plugin = (over: Partial<CatalogPlugin> = {}): CatalogPlugin => ({
    id: "jira",
    title: "Jira",
    description: "Jira issues as tasks.",
    official: true,
    repository: "https://github.com/kodelai/kodel-jira",
    license: "Apache-2.0",
    categories: [],
    keywords: [],
    icon: `a/${"1".repeat(64)}.png`,
    screenshots: [],
    latest: "1.2.0",
    versions: [version()],
    ...over,
  });
  const empty: PlaqueState = { projects: [], node: {}, project: {}, replace: false, risk: false };

  test("y5r7_install_blocked_until_project_and_required_option", () => {
    const p = plugin();
    const v = version();
    const ctx = { hasProjects: true };
    expect(installBlocker(p, v, ctx, empty)).toBe("Pick a project");
    const picked = { ...empty, projects: ["etude"] };
    expect(installBlocker(p, v, ctx, picked)).toBe("Fill in Jira address");
    expect(installBlocker(p, v, ctx, { ...picked, node: { url: "  " } })).toBe(
      "Fill in Jira address",
    );
    expect(installBlocker(p, v, ctx, { ...picked, node: { url: "https://acme" } })).toBeUndefined();
    // A node with no project yet installs on the node alone.
    expect(installBlocker(p, v, { hasProjects: false }, { ...empty, node: { url: "x" } })).toBe(
      undefined,
    );
  });

  test("y5r7_install_replace_has_its_own_tick", () => {
    const ready = { ...empty, projects: ["etude"], node: { url: "https://acme" } };
    const ctx = { hasProjects: true, installed: { from: "git:https://x#c", catalog: false } };
    expect(installBlocker(plugin(), version(), ctx, ready)).toBe("Tick Replace first");
    expect(installBlocker(plugin(), version(), ctx, { ...ready, replace: true })).toBeUndefined();
  });

  test("y5r7_risk_tick_only_for_community_in_red", () => {
    const red = version({
      permissions: [{ key: "exec:make", kind: "exec", text: "Runs make", risk: "high" }],
      options: [],
    });
    const ready = { ...empty, projects: ["etude"] };
    const ctx = { hasProjects: true };
    expect(needsRiskTick(plugin(), red)).toBe(false);
    expect(installBlocker(plugin(), red, ctx, ready)).toBeUndefined();
    const community = plugin({ official: false, author: "Jane" });
    expect(needsRiskTick(community, red)).toBe(true);
    expect(installBlocker(community, red, ctx, ready)).toBe("Tick the box above first");
    expect(installBlocker(community, red, ctx, { ...ready, risk: true })).toBeUndefined();
    expect(needsRiskTick(community, version())).toBe(false);
    // Marked ours but hosted elsewhere: the node asks for the tick, so the window does too.
    expect(needsRiskTick(plugin({ repository: "https://github.com/acme/jira" }), red)).toBe(true);
  });

  test("y5r7_install_body_sends_what_was_shown", () => {
    const v = version();
    const body = installBodyOf(plugin(), v, {
      projects: ["etude", "billing"],
      node: { url: " https://acme.atlassian.net ", space: "ignored at the node" },
      project: { etude: { space: "ENG" }, billing: { space: "" } },
      replace: true,
      risk: true,
    });
    expect(body).toEqual({
      version: "1.2.0",
      shown: shownKey(v.permissions),
      confirmed: false,
      options: { url: "https://acme.atlassian.net" },
      projects: [{ project: "etude", options: { space: "ENG" } }, { project: "billing" }],
      replace: true,
    });
    expect(plaqueOptions(v).project.map((o) => o.name)).toEqual(["space"]);
    expect(appearsIn(v.can)).toEqual(["Task sources", "Connectors"]);
  });
});
