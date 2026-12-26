/**
 * TASK-RDET, part 0.5: the shared skeleton of the plugin api — the one manifest format (`"api": 1`), the places of the
 * window, the permission kinds `links`, `sidecar` and `screen`, tools that run in the sidecar, and the process roles.
 * Decisions: docs/plans/plugin_api_changes.md, sections 0, 2, 3 and 11 (Г8, Г23, Г26–Г29).
 */
import { describe, expect, test } from "bun:test";
import { KodelError } from "../src";
import {
  canonicalConfigV3,
  checkOffKeys,
  grantedManifest,
  linkOptionNames,
  MANIFEST_V2_LIMITS,
  type PluginManifest,
  parseManifest,
  permissionLines,
  roleRights,
  runMethodAllowed,
} from "../src/plugins";

const D = "a".repeat(64);

/** The GitHub plugin as `docs/plans/plugin_api_examples.md` writes it (section 1.1). */
const github = {
  id: "gh-example",
  version: "0.2.0",
  api: 1,
  entry: "plugin.ts",
  title: "GitHub",
  categories: ["tasks", "tools", "steps", "ui"],
  auth: [{ name: "github", provider: "github", title: "GitHub" }],
  permissions: {
    network: ["api.github.com", { option: "api_url" }, "*.actions.githubusercontent.com"],
    links: [{ host: "github.com", any_path: true }, { option: "web_host" }],
    push: true,
  },
  options: {
    type: "object",
    properties: {
      api_url: { type: "string", title: "GitHub Enterprise API" },
      web_host: { type: "string", title: "GitHub Enterprise host" },
    },
  },
  tasks: { capabilities: { runs: "attach", comment: "append", labels: true, query: true } },
  code: { hosts: ["github.com"] },
  tools: [
    {
      name: "pr_get",
      explicit: true,
      read_only: true,
      description: "The pull request of the run.",
      input: { type: "object", properties: {} },
    },
    {
      name: "ci_logs",
      explicit: true,
      read_only: true,
      timeout_s: 120,
      description: "Logs of CI.",
      input: {
        type: "object",
        properties: { check: { type: "string" }, since: { type: "integer" } },
      },
    },
  ],
  checks: [
    { name: "pr_current", description: "The pull request is current." },
    { name: "ci_green", description: "CI is green on the run's HEAD.", wait_s: 2700 },
  ],
  steps: [{ name: "pr", base: "agent", title: "Pull request", tools: ["self.pr_get"] }],
  step_cards: [
    {
      name: "pr",
      html: "ui/pr.html",
      kit: 1,
      when: { step_kinds: ["self.pr"], facts: ["pr"] },
    },
  ],
  run_sections: [{ name: "prs", title: "Pull requests", builtin: "pull_request" }],
  panels: [{ name: "cilog", title: "CI log", html: "ui/cilog.html", kit: 1 }],
};

/** The browser plugin as the examples write it (section 2.1): no entry, everything in the sidecar. */
const browser = {
  id: "browser-example",
  version: "0.1.0",
  api: 1,
  title: "Browser",
  permissions: { sidecar: true, screen: true },
  tools: [
    {
      name: "navigate",
      runs_in: "sidecar",
      description: "Go to an address.",
      input: { type: "object", required: ["url"], properties: { url: { type: "string" } } },
    },
    {
      name: "state",
      runs_in: "sidecar",
      read_only: true,
      screen: false,
      description: "Who drives the screen.",
      input: { type: "object", properties: {} },
    },
  ],
  sidecar: {
    entry: "sidecar.mjs",
    install: {
      label: "Chromium",
      command: ["node", "install.mjs"],
      network: ["playwright.azureedge.net"],
      outputs: {
        "linux-x64": [{ path: "chromium/chrome", sha256: D }],
        "darwin-arm64": [{ path: "chromium/Chromium.app/Contents/MacOS/Chromium", sha256: D }],
      },
    },
    sandbox: {
      none: {},
      disk: {},
      docker: { image: `ghcr.io/kodelai/browser@sha256:${D}` },
      server: { image: `ghcr.io/kodelai/browser-sidecar@sha256:${D}` },
    },
  },
  run_sections: [{ name: "screen", title: "Browser", builtin: "live_screen" }],
  step_cards: [{ name: "screen", builtin: "live_screen" }],
  panels: [{ name: "screen", title: "Browser", builtin: "live_screen" }],
};

const parse = (m: unknown): PluginManifest => parseManifest(JSON.stringify(m));
const issuesOf = (f: () => unknown): string[] => {
  try {
    f();
  } catch (e) {
    if (e instanceof KodelError) {
      const issues = (e.details as { issues?: string[] } | undefined)?.issues;
      return issues ?? [e.message];
    }
    throw e;
  }
  return [];
};
const has = (issues: string[], text: string) =>
  expect(
    issues.some((i) => i.includes(text)),
    `${text} in ${JSON.stringify(issues)}`,
  ).toBe(true);
const minimal = (extra: Record<string, unknown>) => ({
  id: "acme",
  version: "1.0.0",
  api: 1,
  entry: "plugin.ts",
  tools: [{ name: "t", description: "A tool.", input: { type: "object", properties: {} } }],
  ...extra,
});

describe("rdet places", () => {
  test("rdet_examples_of_both_plugins_parse_as_written", () => {
    const g = parse(github);
    expect(g.step_cards).toEqual([
      {
        name: "pr",
        html: "ui/pr.html",
        kit: 1,
        when: { step_kinds: ["gh-example.pr"], facts: ["pr"] },
      },
    ]);
    expect(g.run_sections?.[0]).toEqual({
      name: "prs",
      title: "Pull requests",
      builtin: "pull_request",
    });
    expect(g.checks?.find((c) => c.name === "ci_green")?.wait_s).toBe(2700);
    expect(g.permissions?.links).toEqual([
      { host: "github.com", any_path: true },
      { option: "web_host" },
    ]);
    const b = parse(browser);
    expect(b.entry).toBeUndefined();
    expect(b.tools?.map((t) => [t.name, t.runs_in, t.screen])).toEqual([
      ["navigate", "sidecar", undefined],
      ["state", "sidecar", false],
    ]);
    expect(b.sidecar?.sandbox.docker?.image).toContain("@sha256:");
    expect(b.sidecar?.install?.outputs["linux-x64"]?.[0]?.path).toBe("chromium/chrome");
    // The same name in three lists: a name is unique within its own list only.
    expect([b.run_sections, b.step_cards, b.panels].map((l) => l?.[0]?.name)).toEqual([
      "screen",
      "screen",
      "screen",
    ]);
    expect(b.warnings).toBeUndefined();
  });

  test("rdet_a_place_has_either_html_with_its_kit_or_builtin", () => {
    has(
      issuesOf(() =>
        parse(
          minimal({ panels: [{ name: "a", html: "a.html", kit: 1, builtin: "pull_request" }] }),
        ),
      ),
      "has either html (a page of the plugin) or builtin",
    );
    has(
      issuesOf(() => parse(minimal({ panels: [{ name: "a" }] }))),
      "has either html",
    );
    has(
      issuesOf(() => parse(minimal({ panels: [{ name: "a", html: "a.html" }] }))),
      "kit is required with html",
    );
    has(
      issuesOf(() => parse(minimal({ panels: [{ name: "a", builtin: "pull_request", kit: 1 }] }))),
      "kit goes with html only",
    );
    has(
      issuesOf(() => parse(minimal({ panels: [{ name: "a", html: "../a.html", kit: 1 }] }))),
      "inside the plugin's folder",
    );
    // A kit newer than this kodel's turns that page off, not the manifest.
    const m = parse(minimal({ panels: [{ name: "a", html: "a.html", kit: 9 }] }));
    expect(m.panels?.[0]?.disabled).toContain("ui kit 9");
  });

  test("rdet_an_unknown_component_or_key_turns_off_its_entry_only", () => {
    const m = parse(
      minimal({
        run_sections: [
          { name: "a", builtin: "deployments" },
          { name: "b", builtin: "pull_request", icon: "x" },
          { name: "c", builtin: "pull_request", when: { branch: "main" } },
          { name: "d", builtin: "pull_request" },
        ],
      }),
    );
    expect(m.run_sections?.map((p) => p.disabled === undefined)).toEqual([
      false,
      false,
      false,
      true,
    ]);
    expect(m.warnings?.length).toBe(3);
  });

  test("rdet_live_screen_needs_the_permission_screen", () => {
    const { permissions: _p, ...noScreen } = browser;
    has(
      issuesOf(() => parse({ ...noScreen, permissions: { sidecar: true } })),
      "live_screen shows a screen: it needs the permission screen",
    );
  });

  test("rdet_a_name_is_unique_within_its_list_and_may_be_any_short_name", () => {
    has(
      issuesOf(() =>
        parse(
          minimal({
            panels: [
              { name: "a", builtin: "pull_request" },
              { name: "a", builtin: "pull_request" },
            ],
          }),
        ),
      ),
      '"a" is declared twice in panels',
    );
    const m = parse(
      minimal({
        panels: [
          { name: "constructor", builtin: "pull_request" },
          { name: "to_string", builtin: "pull_request" },
        ],
      }),
    );
    expect(m.panels?.map((p) => p.name)).toEqual(["constructor", "to_string"]);
    has(
      issuesOf(() => parse(minimal({ panels: [{ name: "__proto__", builtin: "pull_request" }] }))),
      "name must be",
    );
  });

  test("rdet_at_most_16_places_in_all", () => {
    const many = (n: number, prefix: string) =>
      Array.from({ length: n }, (_, i) => ({ name: `${prefix}${i}`, builtin: "pull_request" }));
    expect(() =>
      parse(minimal({ panels: many(8, "p"), run_sections: many(8, "s") })),
    ).not.toThrow();
    has(
      issuesOf(() => parse(minimal({ panels: many(9, "p"), run_sections: many(8, "s") }))),
      `at most ${MANIFEST_V2_LIMITS.places}`,
    );
  });

  test("rdet_when_takes_the_agent_step_and_facts_of_the_plugin", () => {
    const m = parse(
      minimal({
        step_cards: [
          {
            name: "a",
            builtin: "pull_request",
            when: { step_kinds: ["agent"], facts: ["pr", "ci"] },
          },
        ],
      }),
    );
    expect(m.step_cards?.[0]?.when).toEqual({ step_kinds: ["agent"], facts: ["pr", "ci"] });
    has(
      issuesOf(() =>
        parse(
          minimal({
            step_cards: [{ name: "a", builtin: "pull_request", when: { facts: ["PR"] } }],
          }),
        ),
      ),
      "is not a key of a fact",
    );
  });

  test("rdet_ui_is_refused_with_what_to_write_instead", () => {
    has(
      issuesOf(() => parse(minimal({ ui: { kit: 1, views: [] } }))),
      "ui is replaced by the top-level lists step_cards, run_sections and panels",
    );
  });
});

describe("rdet permissions", () => {
  test("rdet_links_are_objects_with_an_exact_host", () => {
    const of = (links: unknown) => issuesOf(() => parse(minimal({ permissions: { links } })));
    has(
      of(["github.com"]),
      'a link entry is an object: { "host": "github.com", "any_path": true }',
    );
    has(of([{ host: "*.github.com", any_path: true }]), "one exact host name");
    has(of([{ host: "github.com:8443", any_path: true }]), "one exact host name");
    has(of([{ host: "http://github.com", any_path: true }]), "one exact host name");
    has(of([{ host: "github.com" }]), "either path");
    has(of([{ host: "github.com", path: "kodelai/" }]), "starts with /");
    has(of([{ host: "github.com", path: "/a/../b" }]), "without ..");
    has(of([{ option: "nope" }]), "is not an option of this plugin");
    expect(
      parse(minimal({ permissions: { links: [{ host: "github.com", path: "/kodelai/" }] } }))
        .permissions?.links,
    ).toEqual([{ host: "github.com", path: "/kodelai/" }]);
    const secret = minimal({
      options: { type: "object", properties: { t: { type: "string", secret: true } } },
      permissions: { links: [{ option: "t" }] },
    });
    has(
      issuesOf(() => parse(secret)),
      "a link is never a secret",
    );
  });

  test("rdet_sidecar_and_screen_are_declared_permissions_and_need_their_key", () => {
    has(
      issuesOf(() => parse(minimal({ permissions: { screen: true } }))),
      "permissions.screen is a screen of the sidecar",
    );
    has(
      issuesOf(() => parse(minimal({ permissions: { sidecar: true } }))),
      "declares none (sidecar)",
    );
    has(
      issuesOf(() => parse(minimal({ permissions: { sidecar: "yes" } }))),
      "permissions.sidecar must be true",
    );
    const { permissions: _p, ...rest } = browser;
    const noRight = { ...rest, run_sections: [], step_cards: [], panels: [] };
    has(
      issuesOf(() => parse(noRight)),
      "it needs the permission sidecar",
    );
  });

  test("rdet_lines_of_the_new_kinds_and_turning_them_off", () => {
    const g = parse(github);
    const lines = permissionLines(g);
    expect(lines.filter((l) => l.kind === "links").map((l) => l.key)).toEqual([
      "links:github.com",
      "links:option:web_host",
    ]);
    const b = parse(browser);
    expect(
      permissionLines(b)
        .filter((l) => ["sidecar", "screen"].includes(l.kind))
        .map((l) => [l.key, l.risk]),
    ).toEqual([
      ["sidecar", "high"],
      ["screen", "high"],
    ]);
    expect(checkOffKeys(b, ["screen", "sidecar"])).toEqual(["screen", "sidecar"]);
    // The screen is the sidecar's: turning the sidecar off takes the screen with it.
    expect(grantedManifest(b, ["sidecar"]).permissions).toEqual({});
    expect(grantedManifest(b, ["screen"]).permissions).toEqual({ sidecar: true });
    expect(grantedManifest(g, ["links:github.com"]).permissions?.links).toEqual([
      { option: "web_host" },
    ]);
  });

  test("rdet_a_link_option_is_pinned_by_the_trust_only_where_there_is_one", () => {
    const g = parse(github);
    expect(linkOptionNames(g)).toEqual(["web_host"]);
    const from = { kind: "folder", path: "/p" } as const;
    const a = canonicalConfigV3(from, { web_host: "github.example.com" }, g);
    const b = canonicalConfigV3(from, { web_host: "evil.example.com" }, g);
    expect(a).not.toBe(b);
    // A plugin that links to no option keeps the text it had: no trust is asked again for it.
    const w = parse(minimal({}));
    expect(canonicalConfigV3(from, {}, w)).not.toContain("link_options");
  });
});

describe("rdet tools and entry", () => {
  test("rdet_runs_in_sidecar_needs_the_sidecar_key", () => {
    const of = (tool: Record<string, unknown>) =>
      issuesOf(() =>
        parse(
          minimal({
            tools: [
              {
                name: "t",
                description: "A tool.",
                input: { type: "object", properties: {} },
                ...tool,
              },
            ],
          }),
        ),
      );
    has(of({ runs_in: "sidecar" }), "run in the sidecar");
    has(of({ runs_in: "node" }), 'runs_in must be "sidecar"');
    has(of({ screen: false }), "screen is for a tool that runs in the sidecar");
    has(of({ role: "sidecar" }), "role is not a key");
  });

  test("rdet_entry_may_be_left_out_only_when_nothing_runs_in_the_node", () => {
    const { entry: _e, ...noEntry } = github;
    has(
      issuesOf(() => parse(noEntry)),
      "entry is required",
    );
    has(
      issuesOf(() => parse({ ...minimal({}), entry: undefined })),
      "entry is required",
    );
    // A sidecar with a page in the node needs an entry too.
    has(
      issuesOf(() => parse({ ...browser, panels: [{ name: "x", html: "x.html", kit: 1 }] })),
      "pages (html)",
    );
  });

  test("rdet_sidecar_images_are_pinned_by_digest", () => {
    const withImage = (image: string) => ({
      ...browser,
      sidecar: { ...browser.sidecar, sandbox: { docker: { image } } },
    });
    has(
      issuesOf(() => parse(withImage("ghcr.io/kodelai/browser:latest"))),
      "pinned by its digest",
    );
    has(
      issuesOf(() => parse(withImage(`ghcr.io/kodelai/browser@sha256:${"A".repeat(64)}`))),
      "pinned by its digest",
    );
    expect(() => parse(withImage(`ghcr.io/kodelai/browser:1.0@sha256:${D}`))).not.toThrow();
    has(
      issuesOf(() => parse({ ...browser, sidecar: { ...browser.sidecar, sandbox: {} } })),
      "names no kind of sandbox",
    );
    has(
      issuesOf(() =>
        parse({
          ...browser,
          sidecar: {
            ...browser.sidecar,
            install: {
              ...browser.sidecar.install,
              outputs: { "linux-x64": [{ path: "../x", sha256: D }] },
            },
          },
        }),
      ),
      "inside the install folder",
    );
  });

  test("rdet_wait_s_of_a_check_is_at_most_six_hours", () => {
    const check = (wait_s: number) =>
      minimal({ checks: [{ name: "c", wait_s }], tools: undefined, steps: undefined });
    expect(parse(check(21_600)).checks?.[0]?.wait_s).toBe(21_600);
    has(
      issuesOf(() => parse(check(21_601))),
      "wait_s must be a whole number, 1 to 21600",
    );
  });
});

describe("rdet roles", () => {
  test("rdet_a_views_call_is_read_only_and_never_writes_the_working_copy", () => {
    expect(roleRights("views")).toEqual({ runRead: true, runWrite: false, readOnly: true });
    for (const m of [
      "host.run.write",
      "host.run.apply",
      "host.run.exec",
      "host.run.push",
      "host.run.fetchBase",
    ])
      expect(runMethodAllowed("views", m)).toBe(false);
    for (const m of ["host.run.read", "host.run.files", "host.run.diff", "host.run.head"])
      expect(runMethodAllowed("views", m)).toBe(true);
    expect(runMethodAllowed("steps", "host.run.push")).toBe(true);
    expect(runMethodAllowed("tools", "host.run.exec")).toBe(true);
    // The sidecar works on the agent's files where it runs, never through the node.
    expect(runMethodAllowed("sidecar", "host.run.read")).toBe(false);
  });
});
