import { describe, expect, test } from "bun:test";
import { KodelError } from "../src";
import {
  checkApi,
  checkOptionsSchema,
  compareKodelVersions,
  MANIFEST_V2_LIMITS,
  type PluginManifest,
  parseManifest,
  RESERVED_PLUGIN_IDS,
  secretFields,
  validateOptions,
} from "../src/plugins";

const weather = {
  id: "weather",
  version: "0.1.0",
  api: 2,
  entry: "plugin.ts",
  description: "Weather forecasts for the agent.",
  permissions: { network: ["api.weather.example.com"] },
  options: {
    type: "object",
    properties: {
      token: { type: "string", secret: true, title: "API token", description: "Create one." },
    },
    required: ["token"],
  },
  tools: [
    {
      name: "forecast",
      description: "The weather forecast for a city for the next days.",
      read_only: true,
      input: {
        type: "object",
        required: ["city"],
        properties: {
          city: { type: "string", description: "A city name, in English." },
          days: { type: "integer", minimum: 1, maximum: 7, default: 3 },
        },
      },
    },
  ],
};

const analyzer = {
  id: "analyzer",
  version: "2.0.0-beta.1",
  api: 2,
  entry: "plugin.ts",
  title: "Analyzer",
  requires: { kodel: "0.4" },
  permissions: {
    network: ["api.analyzer.example.com", "*.cdn.example.com", { option: "api_url" }],
    read: ["**", { path: ".env", ignored: true }],
    exec: ["semgrep scan **", "npm run lint"],
    write: ["index.html", { path: "docs/**", repo: "web" }],
    push: { workflows: true },
  },
  options: {
    type: "object",
    properties: {
      api_url: { type: "string", format: "url", title: "API address", scope: "project" },
      token: { type: "string", secret: true, scope: "project" },
      mode: { type: "string", format: "multiline" },
    },
  },
  auth: [
    {
      name: "account",
      provider: "oauth2",
      title: "Analyzer account",
      required: true,
      flows: ["device", "code"],
      authorize_url: "https://auth.analyzer.example.com/authorize",
      token_url: "https://auth.analyzer.example.com/token",
      device_url: "https://auth.analyzer.example.com/device",
      scopes: ["scan:read"],
      client_id: "kodel-analyzer",
    },
    { name: "github", provider: "github", scopes: ["repo:read"] },
  ],
  tools: [
    {
      name: "findings",
      explicit: true,
      read_only: true,
      per_attempt: 20,
      timeout_s: 30,
      description: "What the analyzer finds in the changes of your run now.",
      input: { type: "object", properties: {} },
    },
  ],
  checks: [
    {
      name: "clean",
      description: "The analyzer finds nothing at or above the severity.",
      timeout_s: 120,
      params: {
        type: "object",
        properties: { severity: { type: "string", enum: ["error", "warning"], default: "error" } },
      },
    },
  ],
  steps: [
    {
      name: "fix",
      base: "agent",
      title: "Fix analyzer findings",
      description: "The agent fixes what the analyzer finds until it finds nothing.",
      settings: {
        type: "object",
        properties: {
          max_rounds: { type: "integer", minimum: 1, maximum: 10, default: 3, title: "Rounds" },
        },
      },
      outcomes: [{ name: "done", title: "Clean" }, "gave_up"],
      tools: ["self.findings"],
    },
  ],
  ui: {
    kit: 1,
    views: [
      {
        id: "analyzer",
        placement: "run.section",
        title: "Analyzer",
        when: { step_kinds: ["analyzer.fix"] },
        html: "ui/section.html",
      },
      { id: "pr", placement: "run.section", title: "Pull request", block: "pull_request" },
    ],
  },
  author: { name: "Acme", url: "https://acme.dev" },
  homepage: "https://acme.dev/kodel-analyzer",
  repository: "https://github.com/acme/kodel-analyzer",
  license: "Apache-2.0",
  icon: "icon.svg",
  categories: ["steps", "checks"],
  keywords: ["lint"],
  screenshots: ["docs/screen-1.png"],
};

const tracker1 = {
  id: "acme-tracker",
  version: "0.1.0",
  entry: "plugin.ts",
  tasks: {
    capabilities: {
      subtasks: true,
      runs: "attach",
      comment: "append",
      fields: true,
      priority: true,
      types: true,
    },
  },
};

const parse = (m: unknown, kodel?: string) =>
  parseManifest(JSON.stringify(m), kodel === undefined ? {} : { kodel });

const refusal = (f: () => unknown): KodelError => {
  try {
    f();
  } catch (e) {
    if (e instanceof KodelError) return e;
    throw e;
  }
  throw new Error("not refused");
};

const issuesOf = (f: () => unknown): string[] =>
  (refusal(f).details?.issues as string[] | undefined) ?? [];

const has = (issues: string[], part: string) =>
  expect(issues.some((i) => i.includes(part))).toBe(true);

const with2 = (extra: Record<string, unknown>, base: Record<string, unknown> = weather) => ({
  ...base,
  ...extra,
});

describe("plugin api 2: the envelope", () => {
  test("papi2_manifest_without_api_reads_as_api_1", () => {
    const m = parse(tracker1);
    expect(m.api).toBe(1);
    expect(m.tasks?.capabilities.runs).toBe("attach");
    expect(m.warnings).toBeUndefined();
  });

  test("papi2_api_1_manifest_with_api_2_keys_gets_one_error_add_api_2", () => {
    const issues = issuesOf(() =>
      parse({ ...tracker1, permissions: { network: ["x.example.com"] }, auth: [], network: 5 }),
    );
    expect(issues).toEqual(['this manifest uses "api": 2 keys (permissions, auth): add "api": 2']);
    expect(issuesOf(() => parse({ ...tracker1, api: 1, steps: [] }))).toEqual([
      'this manifest uses "api": 2 keys (steps): set "api": 2',
    ]);
    const nested = issuesOf(() =>
      parse({
        ...tracker1,
        options: { type: "object", properties: { t: { type: "string", secret: true } } },
        tools: [{ name: "a", explicit: true }],
      }),
    );
    expect(nested).toEqual([
      'this manifest uses "api": 2 keys (tools[].explicit, options.secret): add "api": 2',
    ]);
  });

  test("papi2_newer_api_is_unsupported_before_the_rest_is_read", () => {
    const e = refusal(() => parse({ id: "future", api: 3, whatever: { a: 1 } }));
    expect(e.code).toBe("PLUGIN_API_UNSUPPORTED");
    expect(e.message).toBe(
      'plugin "future" is written for plugin api 3; this kodel supports 1-2: update kodel',
    );
    for (const api of [0, -1, 1.5, "2"]) {
      expect(refusal(() => parse({ ...weather, api })).code).toBe("PLUGIN_INVALID");
    }
  });

  test("papi2_requires_kodel_newer_than_this_kodel_is_unsupported", () => {
    const e = refusal(() => parse({ ...analyzer, permissions: "broken" }, "0.3.1"));
    expect(e.code).toBe("PLUGIN_API_UNSUPPORTED");
    expect(e.message).toBe(
      'plugin "analyzer" needs kodel 0.4 or newer; this is kodel 0.3.1: update kodel',
    );
    expect(parse(analyzer, "0.4.0").requires).toEqual({ kodel: "0.4" });
    expect(parse(analyzer, "0.4.0-beta.2").requires).toEqual({ kodel: "0.4" });
    expect(parse(analyzer, "1.0.0").id).toBe("analyzer");
    // Without the version of this kodel the requirement is kept, not checked.
    expect(parse(analyzer).requires).toEqual({ kodel: "0.4" });
    has(
      issuesOf(() => parse({ ...analyzer, requires: { kodel: "four" } })),
      "requires.kodel",
    );
    has(
      issuesOf(() => parse({ ...analyzer, requires: { kodel: "0.4", node: 25 } })),
      "requires.node is not a requirement",
    );
  });

  test("papi2_kodel_versions_compare_by_release", () => {
    expect(compareKodelVersions("0.4", "0.4.0")).toBe(0);
    expect(compareKodelVersions("0.3.9", "0.4")).toBe(-1);
    expect(compareKodelVersions("0.10.0", "0.9.9")).toBe(1);
    expect(compareKodelVersions("0.4.0-beta.1", "0.4")).toBe(0);
    expect(compareKodelVersions("x", "0.4")).toBeUndefined();
  });

  test("papi3_api_2_is_run_by_the_runtime_of_part_3", () => {
    const m = parse(weather);
    expect(m.api).toBe(2);
    expect(() => checkApi(m)).not.toThrow();
    expect(() => checkApi(parse(tracker1))).not.toThrow();
    const e = refusal(() => checkApi({ ...m, api: 3 }));
    expect(e.code).toBe("PLUGIN_API_UNSUPPORTED");
    expect(e.message).toContain("runs plugin api 1-2 so far");
  });
});

describe("plugin api 2: the body", () => {
  test("papi2_full_manifest_parses_into_its_object_forms", () => {
    const m: PluginManifest = parse(analyzer);
    expect(m.env).toEqual([]);
    expect(m.network).toEqual([]);
    expect(m.credentials).toEqual([]);
    expect(m.title).toBe("Analyzer");
    expect(m.permissions).toEqual({
      network: [
        { host: "api.analyzer.example.com" },
        { host: "*.cdn.example.com" },
        { option: "api_url" },
      ],
      read: [{ path: "**" }, { path: ".env", ignored: true }],
      write: [{ path: "index.html" }, { path: "docs/**", repo: "web" }],
      exec: [{ command: "semgrep scan **" }, { command: "npm run lint" }],
      push: { workflows: true },
    });
    expect(m.auth?.map((a) => [a.name, a.provider, a.required, a.disabled])).toEqual([
      ["account", "oauth2", true, undefined],
      ["github", "github", false, undefined],
    ]);
    expect(m.tools?.[0]).toMatchObject({ name: "findings", explicit: true, per_attempt: 20 });
    expect(m.steps?.[0]).toMatchObject({
      name: "fix",
      base: "agent",
      outcomes: [{ name: "done", title: "Clean" }, { name: "gave_up" }],
      tools: ["analyzer.findings"],
    });
    expect(m.checks?.[0]).toMatchObject({ name: "clean", timeout_s: 120 });
    expect(m.ui?.views.map((v) => [v.id, v.disabled])).toEqual([
      ["analyzer", undefined],
      ["pr", undefined],
    ]);
    expect(m.meta).toMatchObject({ license: "Apache-2.0", categories: ["steps", "checks"] });
    expect(m.warnings).toBeUndefined();
    expect(secretFields(m.options)).toEqual(["token"]);
  });

  test("papi2_step_without_outcomes_has_done", () => {
    const m = parse(
      with2({ steps: [{ name: "go", base: "agent" }] }, { ...analyzer, ui: undefined }),
    );
    expect(m.steps?.[0]?.outcomes).toEqual([{ name: "done" }]);
  });

  test("papi2_api_1_keys_refused_with_a_hint", () => {
    const issues = issuesOf(() =>
      parse(
        with2({
          env: ["TOKEN"],
          network: ["x.example.com"],
          credentials: ["github"],
          fs: [],
          options: { type: "object", properties: { t: { type: "string", format: "env-name" } } },
        }),
      ),
    );
    has(issues, 'env is plugin api 1: declare each secret as an option field with "secret": true');
    has(issues, "network is plugin api 1: move the hosts to permissions.network");
    has(issues, "credentials is plugin api 1: declare the sign-in in auth");
    has(issues, "fs is plugin api 1");
    has(
      issues,
      'format env-name is plugin api 1; in api 2 declare the field itself with "secret": true',
    );
  });

  test("papi2_unknown_key_of_the_strict_zone_refuses_with_every_issue", () => {
    const e = refusal(() =>
      parse({
        ...analyzer,
        hooks: [],
        permissions: { ...analyzer.permissions, fs: ["x"] },
        tools: [{ ...analyzer.tools[0], cache: true }],
        checks: [{ ...analyzer.checks[0], if: "x" }],
        steps: [{ ...analyzer.steps[0], prompt: "x" }],
        auth: [{ ...analyzer.auth[0], extra: 1 }],
        tasks: { capabilities: {}, sync: true },
        dynamic_tools: { refresh: 5 },
      }),
    );
    expect(e.code).toBe("PLUGIN_INVALID");
    const issues = e.details?.issues as string[];
    has(issues, '"hooks" is not a key of a plugin manifest (api 2)');
    has(issues, "permissions.fs is not a permission");
    has(issues, "tools[0].cache is not a key");
    has(issues, "checks[0].if is not a key");
    has(issues, "steps[0].prompt is not a key");
    has(issues, "auth[0].extra is not a key");
    has(issues, "tasks.sync is not a key");
    has(issues, "dynamic_tools.refresh is not a key");
    expect(issues.length).toBeGreaterThanOrEqual(8);
  });

  test("papi2_unknown_key_of_the_display_zone_is_passed_over_with_a_warning", () => {
    const m = parse({
      ...analyzer,
      author: { name: "Acme", avatar: "a.png" },
      tasks: { capabilities: { query: true, sorting: true } },
      ui: {
        kit: 1,
        theme: "dark",
        views: [{ id: "a", placement: "run.section", html: "ui/a.html", icon: "x" }],
      },
    });
    expect(m.warnings).toEqual([
      "tasks.capabilities.sorting is not known to this kodel: passed over",
      "ui.theme is not known to this kodel: passed over",
      "ui.views[0].icon is not known to this kodel: passed over",
      "author.avatar is not known to this kodel: passed over",
    ]);
    expect(m.tasks?.capabilities).toMatchObject({ query: true, runs: "none", subtasks: false });
    expect(m.ui?.views[0]?.disabled).toBeUndefined();
  });

  test("papi2_unknown_value_of_an_open_enumeration_turns_off_only_its_element", () => {
    const m = parse({
      ...analyzer,
      auth: [
        ...analyzer.auth,
        { name: "lab", provider: "gitlab", instance_url: "https://gitlab.example.com" },
        {
          name: "magic",
          provider: "oauth2",
          flows: ["magic-link"],
          token_url: "https://a.example.com/t",
        },
      ],
      steps: [...analyzer.steps, { name: "script", base: "code", run: "x" }],
      ui: {
        views: [
          { id: "a", placement: "sidebar.top", html: "ui/a.html" },
          { id: "b", placement: "run.section", block: "deployments" },
          { id: "c", placement: "run.section", html: "ui/c.html", when: { branch: "main" } },
          { id: "d", placement: "step.card", html: "ui/d.html" },
        ],
      },
      categories: ["steps", "robots"],
    });
    expect(m.auth?.find((a) => a.name === "lab")?.disabled).toContain(
      'provider "gitlab" comes in a later version',
    );
    expect(m.auth?.find((a) => a.name === "account")?.disabled).toBeUndefined();
    expect(m.auth?.find((a) => a.name === "magic")?.flows).toEqual(["magic-link"]);
    expect(m.steps?.find((s) => s.name === "script")?.disabled).toContain('"code"');
    expect(m.steps?.find((s) => s.name === "fix")?.disabled).toBeUndefined();
    expect(m.ui?.views.map((v) => v.disabled === undefined)).toEqual([false, false, false, true]);
    expect(m.ui?.views[2]?.disabled).toContain("when.branch");
    expect(m.meta?.categories).toEqual(["steps"]);
    expect(m.warnings?.length).toBeGreaterThanOrEqual(6);
    // An unknown kit turns off the views written in HTML, not the window's own blocks.
    const k = parse({
      ...analyzer,
      ui: {
        kit: 2,
        views: [
          { id: "a", placement: "run.section", html: "ui/a.html" },
          { id: "b", placement: "run.section", block: "pull_request" },
        ],
      },
    });
    expect(k.ui?.views.map((v) => v.disabled === undefined)).toEqual([false, true]);
    // Unknown formats are plain fields.
    expect(
      parse(
        with2({
          options: { type: "object", properties: { c: { type: "string", format: "color" } } },
        }),
      ).options?.properties.c,
    ).toEqual({ type: "string", format: "color" });
  });

  test("papi2_unknown_value_inside_permissions_is_always_an_error", () => {
    const of = (permissions: unknown) => issuesOf(() => parse(with2({ permissions })));
    has(of({ network: [{ host: "a.example.com", cidr: "10/8" }] }), "network[0].cidr is not a key");
    has(of({ read: [{ path: "src/**", depth: 2 }] }), "read[0].depth is not a key");
    has(of({ write: [{ path: "a", ignored: true }] }), "write[0].ignored is not a key");
    has(of({ exec: [{ command: "npm test", shell: true }] }), "exec[0].shell is not a key");
    has(of({ push: "yes" }), 'permissions.push must be true or { "workflows": true }');
    has(of({ push: { force: true } }), "permissions.push.force is not a key");
    has(of({ network: ["ftp://files.example.com"] }), "ftp:// is not a scheme");
    has(of({ network: [{ option: "nope" }] }), 'option "nope" is not an option');
    has(
      of({ network: [{ option: "token" }] }),
      "option token is a secret; a host is never a secret",
    );
    has(of({ network: ["a.example.com", "a.example.com"] }), "is listed twice");
    expect(parse(with2({ permissions: { push: true } })).permissions?.push).toEqual({
      workflows: false,
    });
  });

  test("papi2_version_is_semver", () => {
    for (const version of ["1.4.2", "2.0.0-beta.1", "0.0.1+build.5"]) {
      expect(parse(with2({ version })).version).toBe(version);
    }
    for (const version of ["1.4", "v1.4.2", "latest", "01.2.3", 1]) {
      has(
        issuesOf(() => parse(with2({ version }))),
        "version must be semver",
      );
    }
  });

  test("papi2_reserved_ids_refused", () => {
    for (const id of [...RESERVED_PLUGIN_IDS, "kodel-tools", "x-weather"]) {
      if (!/^[a-z][a-z0-9-]{1,30}$/.test(id)) continue;
      has(
        issuesOf(() => parse(with2({ id }))),
        "is taken by kodel",
      );
    }
    // Api 1 reads as it always did: the bundled GitHub plugin is `github`.
    expect(parse({ ...tracker1, id: "github", api: 1 }).id).toBe("github");
  });

  test("papi2_tool_name_is_id__name_at_most_48_without_a_double_underscore", () => {
    const tool = (name: string) => ({ ...weather.tools[0], name });
    const room = MANIFEST_V2_LIMITS.toolFullName - "weather__".length;
    expect(
      parse(with2({ tools: [tool(`a${"b".repeat(room - 1)}`)] })).tools?.[0]?.name,
    ).toHaveLength(room);
    expect(issuesOf(() => parse(with2({ tools: [tool(`a${"b".repeat(room)}`)] })))).toEqual([
      `tools[0].name: weather__a${"b".repeat(room)} is 1 characters too long (an agent sees <id>__<name>, at most 48)`,
    ]);
    for (const name of ["get__user", "_x", "Get", "1x", "a-b", ""]) {
      has(
        issuesOf(() => parse(with2({ tools: [tool(name)] }))),
        "tools[0].name must be",
      );
    }
    expect(parse(with2({ tools: [tool("get_user_by_id")] })).tools?.[0]?.name).toBe(
      "get_user_by_id",
    );
  });

  test("papi2_tool_keys_explicit_per_attempt_timeout_and_reserved_audience", () => {
    const tool = (extra: Record<string, unknown>) => [{ ...weather.tools[0], ...extra }];
    has(
      issuesOf(() => parse(with2({ tools: tool({ audience: ["manager"] }) }))),
      "audience is reserved",
    );
    has(
      issuesOf(() => parse(with2({ tools: tool({ explicit: "yes" }) }))),
      "explicit must be true or false",
    );
    has(
      issuesOf(() => parse(with2({ tools: tool({ per_attempt: 0 }) }))),
      "per_attempt must be",
    );
    has(
      issuesOf(() => parse(with2({ tools: tool({ timeout_s: 601 }) }))),
      "timeout_s must be",
    );
    has(
      issuesOf(() =>
        parse(
          with2({
            tools: tool({
              input: { type: "object", properties: { k: { type: "string", secret: true } } },
            }),
          }),
        ),
      ),
      'tools[0].input.k: "secret" is not in the supported subset',
    );
    expect(
      parse(with2({ tools: tool({ explicit: true, per_attempt: 3, timeout_s: 600 }) })).tools?.[0],
    ).toMatchObject({ explicit: true, per_attempt: 3, timeout_s: 600 });
  });

  test("papi2_limits_of_section_17", () => {
    const L = MANIFEST_V2_LIMITS;
    const tools = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...weather.tools[0], name: `t${i}` }));
    has(
      issuesOf(() => parse(with2({ tools: tools(L.tools + 1) }))),
      `tools: at most ${L.tools}`,
    );
    expect(parse(with2({ tools: tools(L.tools) })).tools).toHaveLength(L.tools);
    const hosts = (n: number) => Array.from({ length: n }, (_, i) => `h${i}.example.com`);
    has(
      issuesOf(() => parse(with2({ permissions: { network: hosts(21) } }))),
      "network: at most 20",
    );
    const paths = (n: number) => Array.from({ length: n }, (_, i) => `p${i}/**`);
    for (const kind of ["read", "write"]) {
      has(
        issuesOf(() => parse(with2({ permissions: { [kind]: paths(51) } }))),
        `${kind}: at most 50`,
      );
    }
    has(
      issuesOf(() =>
        parse(with2({ permissions: { exec: paths(51).map((p) => `cmd ${p.slice(0, 2)}`) } })),
      ),
      "exec: at most 50",
    );
    const steps = Array.from({ length: L.steps + 1 }, (_, i) => ({ name: `s${i}`, base: "agent" }));
    has(
      issuesOf(() => parse(with2({ steps }))),
      `steps: at most ${L.steps}`,
    );
    const checks = Array.from({ length: L.checks + 1 }, (_, i) => ({ name: `c${i}` }));
    has(
      issuesOf(() => parse(with2({ checks }))),
      `checks: at most ${L.checks}`,
    );
    has(
      issuesOf(() => parse(with2({ checks: [{ name: "c", timeout_s: L.checkTimeoutS + 1 }] }))),
      "checks[0].timeout_s must be",
    );
    has(
      issuesOf(() => parse(with2({ description: "x".repeat(L.description + 1) }))),
      "description must be text of 1 to 200",
    );
    has(
      issuesOf(() =>
        parse(
          with2({
            tools: [{ ...weather.tools[0], description: "x".repeat(L.toolDescription + 1) }],
          }),
        ),
      ),
      "tools[0].description must be text of at most 1000",
    );
    // The size counts bytes: 64 KiB of text that is longer in UTF-8 is refused.
    has(
      issuesOf(() =>
        parseManifest(JSON.stringify({ ...weather, description: "ж".repeat(33 * 1024) })),
      ),
      "is larger than 65536 bytes",
    );
  });

  test("papi2_text_for_people_holds_no_control_or_bidi_character", () => {
    for (const title of ["Git‮Hub", "a\u0007b", "a\nb"]) {
      has(
        issuesOf(() => parse(with2({ title }))),
        "title holds a control or text-direction character",
      );
    }
    has(
      issuesOf(() => parse(with2({ author: { name: "⁦Acme" } }))),
      "author.name holds a control",
    );
  });

  test("papi2_auth_oauth2_needs_its_addresses_over_https", () => {
    const auth = (extra: Record<string, unknown>) => [
      {
        name: "account",
        provider: "oauth2",
        flows: ["device"],
        token_url: "https://a.example.com/t",
        ...extra,
      },
    ];
    has(
      issuesOf(() => parse(with2({ auth: auth({}) }))),
      "auth[0].device_url is required by the device flow",
    );
    has(
      issuesOf(() => parse(with2({ auth: auth({ device_url: "http://a.example.com/d" }) }))),
      "auth[0].device_url must be an https address",
    );
    has(
      issuesOf(() => parse(with2({ auth: auth({ flows: ["code"], device_url: undefined }) }))),
      "authorize_url is required by the code flow",
    );
    has(
      issuesOf(() => parse(with2({ auth: auth({ flows: [] }) }))),
      "flows must name",
    );
    has(
      issuesOf(() =>
        parse(with2({ auth: [{ name: "gh", provider: "github", token_url: "https://x" }] })),
      ),
      "auth[0].token_url is not a key",
    );
    has(
      issuesOf(() =>
        parse(
          with2({
            auth: [
              { name: "a", provider: "github" },
              { name: "a", provider: "github" },
            ],
          }),
        ),
      ),
      'auth[1].name: "a" is declared twice',
    );
  });

  test("papi2_options_secret_scope_and_title", () => {
    const opts = (p: Record<string, unknown>) => ({ type: "object", properties: { f: p } });
    const of = (p: Record<string, unknown>) => checkOptionsSchema(opts(p), { api: 2 });
    expect(of({ type: "string", secret: true, scope: "project", title: "Token" })).toEqual([]);
    has(of({ type: "integer", secret: true }), "only a string can be a secret");
    has(of({ type: "string", secret: true, default: "x" }), "a secret has no default");
    has(of({ type: "string", secret: true, enum: ["a"] }), "a secret is not chosen from a list");
    has(of({ type: "string", scope: "run" }), "scope must be node or project");
    has(of({ type: "string", title: 5 }), "title must be text");
    expect(
      of({ type: "array", items: { type: "string" }, scope: "project", title: "List" }),
    ).toEqual([]);
    has(
      of({ type: "array", items: { type: "string", secret: true } }),
      '"secret" is not in the supported subset',
    );
    // Api 1 reads its subset as before.
    has(
      checkOptionsSchema(opts({ type: "string", secret: true })),
      '"secret" is not in the supported',
    );
    has(
      checkOptionsSchema(opts({ type: "string", format: "email" })),
      "format must be env-name or url",
    );
    // A step's settings and a check's params take a title, never a secret or a scope.
    has(
      checkOptionsSchema(opts({ type: "string", scope: "project" }), {
        api: 2,
        role: "schema",
        at: "settings",
      }),
      'settings.f: "scope" is not in the supported subset',
    );
    const schema = parse(with2({ options: opts({ type: "string", format: "email" }) })).options;
    expect(validateOptions(schema, { f: "a@b.example" }).ok).toBe(true);
    expect(validateOptions(schema, { f: "nobody" }).ok).toBe(false);
    const open = parse(with2({ options: opts({ type: "string", format: "color" }) })).options;
    expect(validateOptions(open, { f: "anything" }).ok).toBe(true);
  });

  test("papi2_step_tools_are_only_the_plugins_own", () => {
    const step = (tools: unknown[]) => ({
      ...analyzer,
      steps: [{ name: "fix", base: "agent", tools }],
    });
    expect(parse(step(["self.findings", "analyzer.findings"])).steps?.[0]?.tools).toEqual([
      "analyzer.findings",
    ]);
    for (const t of ["wiki.search", "mcp.github.get_issue", "self.*", "findings"]) {
      has(
        issuesOf(() => parse(step([t]))),
        "is not a tool of this plugin (self.<tool>)",
      );
    }
    has(
      issuesOf(() => parse(step(["self.nothing"]))),
      'the plugin declares no tool "nothing"',
    );
  });

  test("papi2_step_outcomes_are_names_or_objects", () => {
    const step = (outcomes: unknown) => ({
      ...analyzer,
      steps: [{ name: "fix", base: "agent", outcomes }],
    });
    has(
      issuesOf(() => parse(step([]))),
      "a step has at least one outcome",
    );
    has(
      issuesOf(() => parse(step(["done", "done"]))),
      '"done" is declared twice',
    );
    has(
      issuesOf(() => parse(step(["restart_failed"]))),
      "is the engine's own outcome",
    );
    has(
      issuesOf(() => parse(step([{ name: "ok", label: "x" }]))),
      "outcomes[0].label is not a key",
    );
  });

  test("papi2_dynamic_tools_is_true_or_an_empty_object", () => {
    const { tools: _, ...noTools } = weather;
    expect(parse({ ...noTools, dynamic_tools: true }).dynamic_tools).toBe(true);
    expect(parse({ ...noTools, dynamic_tools: {} }).dynamic_tools).toBe(true);
    for (const d of [false, "yes", 1, []]) {
      has(
        issuesOf(() => parse({ ...noTools, dynamic_tools: d })),
        "dynamic_tools must be true or {}",
      );
    }
  });

  test("papi2_a_plugin_provides_something", () => {
    const { tools: _, ...noTools } = weather;
    has(
      issuesOf(() => parse(noTools)),
      "the plugin provides nothing",
    );
  });

  test("papi2_meta_files_stay_inside_the_folder_and_links_are_https", () => {
    has(
      issuesOf(() => parse(with2({ icon: "../icon.svg" }))),
      "icon must be",
    );
    has(
      issuesOf(() => parse(with2({ icon: "icon.gif" }))),
      "icon must be",
    );
    has(
      issuesOf(() => parse(with2({ screenshots: ["/etc/a.png"] }))),
      "screenshots[0] must be",
    );
    has(
      issuesOf(() => parse(with2({ homepage: "http://acme.dev" }))),
      "homepage must be an https",
    );
    has(
      issuesOf(() => parse(with2({ homepage: "https://u:p@acme.dev" }))),
      "without a user",
    );
    has(
      issuesOf(() =>
        parse(with2({ ui: { views: [{ id: "a", placement: "run.section", html: "../x.html" }] } })),
      ),
      "html must be an .html file inside",
    );
    has(
      issuesOf(() =>
        parse(
          with2({
            ui: {
              views: [{ id: "a", placement: "run.section", html: "a.html", block: "pull_request" }],
            },
          }),
        ),
      ),
      "has either html or block",
    );
  });
});
