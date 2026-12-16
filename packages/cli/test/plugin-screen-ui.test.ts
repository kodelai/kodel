/**
 * Plugin api 2, part 9: the screen of one plugin works out its state, its lines and its settings without drawing
 * (`packages/ui/src/plugin-screen-model.ts`), and the client asks the node for secrets and sign-ins at the addresses
 * of part 2 (docs/plans/plugin_api_design.md, sections 5, 6 and 13).
 */
import { describe, expect, test } from "bun:test";
import {
  createNodeClient,
  type PluginAuthView,
  type PluginOptionsSchema,
  type PluginSignInView,
  type PluginUpdateView,
  type PluginView,
} from "@kodel-ai/node-client";
import {
  allowedKeys,
  canLines,
  canSignIn,
  offKeys,
  permissionLines,
  permissionsEditable,
  plainOptions,
  plainSchema,
  pluginSource,
  pluginState,
  secretWords,
  signInButton,
  signInWords,
  updateLabel,
  verificationLink,
} from "../../ui/src/plugin-screen-model";

const hashes = { tree: "a".repeat(64), manifest: "b".repeat(64), config: "c".repeat(64) };

const plugin = (over: Partial<PluginView> = {}): PluginView => ({
  id: "gitlab",
  source: "gitlab",
  from: `git:https://example.com/kodel-gitlab.git#${"1".repeat(40)}`,
  state: "trusted",
  api: 2,
  summary: {
    plugin: "gitlab",
    version: "1.4.2",
    from: "git:https://example.com/kodel-gitlab.git",
    surfaces: ["tasks"],
    capabilities: ["labels", "query"],
    reads: [],
    talks_to: ["gitlab.example.com"],
    receives: ["run ids"],
    options: {},
    source: {},
    hashes,
    files: 3,
    bytes: 4096,
  },
  ...over,
});

const auth = (over: Partial<PluginAuthView> = {}): PluginAuthView => ({
  plugin: "gitlab",
  secrets: [],
  sign_ins: [],
  waits: [],
  ...over,
});

const signIn = (over: Partial<PluginSignInView> = {}): PluginSignInView => ({
  name: "account",
  provider: "oauth2",
  title: "GitLab account",
  required: true,
  signed_in: false,
  flows: ["device"],
  hosts: ["gitlab.example.com"],
  client_overridden: false,
  client_secret_set: false,
  ...over,
});

describe("plugin api 2, part 9: the plugin's screen", () => {
  test("papi9_state_names_what_blocks_the_plugin_most_urgent_first", () => {
    expect(pluginState(plugin({ state: "broken" }), undefined, undefined).word).toBe("Error");
    const untrusted = pluginState(plugin({ state: "untrusted" }), undefined, undefined);
    expect(untrusted).toMatchObject({ word: "Waits for trust", action: { kind: "trust" } });
    expect(
      pluginState(plugin({ state: "changed", changed: ["code", "config"] }), undefined, undefined)
        .note,
    ).toContain("code and settings changed");
    const token = pluginState(
      plugin({ update: { version: "1.5.0", changes: [], grown: [] } }),
      auth({ waits: [{ kind: "secret", name: "token", title: "API token" }] }),
      undefined,
    );
    expect(token).toMatchObject({
      word: "Needs a token",
      action: { kind: "token", field: "token", label: "Set API token" },
    });
    const signin = pluginState(
      plugin(),
      auth({ waits: [{ kind: "sign_in", name: "account", title: "GitLab account" }] }),
      undefined,
    );
    expect(signin).toMatchObject({
      word: "Needs sign-in",
      action: { kind: "sign_in", name: "account" },
    });
    // A sign-in this kodel cannot run has no button: the reason says why.
    const later = pluginState(
      plugin(),
      auth({ waits: [{ kind: "sign_in", name: "account", title: "X", reason: "Comes later." }] }),
      undefined,
    );
    expect(later.action).toBeUndefined();
    expect(later.note).toBe("Comes later.");
    expect(
      pluginState(
        plugin({ update: { version: "1.5.0", changes: [], grown: [] } }),
        auth(),
        undefined,
      ),
    ).toMatchObject({
      word: "Update available",
      action: { kind: "update", label: "Update to 1.5.0" },
    });
    // A moved tag is a warning, never an update.
    expect(
      pluginState(
        plugin({ update: { version: "1.4.2", changes: [], grown: [], retagged: true } }),
        auth(),
        undefined,
      ).word,
    ).toBe("Working");
    expect(pluginState(plugin(), auth(), undefined)).toEqual({ word: "Working", tone: "ok" });
  });

  test("papi9_secret_fields_never_reach_the_settings_form", () => {
    const schema: PluginOptionsSchema = {
      type: "object",
      properties: {
        url: { type: "string", title: "GitLab address", format: "url" },
        token: { type: "string", title: "API token", secret: true },
        space: { type: "string", scope: "project" },
      },
      required: ["url", "token"],
    };
    const plain = plainSchema(schema);
    expect(Object.keys(plain?.properties ?? {})).toEqual(["url", "space"]);
    expect(plain?.required).toEqual(["url"]);
    // A value a secret field had in the settings is never sent back with them.
    expect(plainOptions({ url: "https://g", token: "glpat-xyz", space: "ENG" }, schema)).toEqual({
      url: "https://g",
      space: "ENG",
    });
    expect(
      plainSchema({ type: "object", properties: { token: { type: "string", secret: true } } }),
    ).toBeUndefined();
  });

  test("papi9_a_secret_reads_as_set_by_whom_and_when_never_its_value", () => {
    const now = Date.UTC(2026, 11, 16);
    const set = secretWords(
      {
        field: "token",
        scope: "project",
        required: true,
        set: true,
        set_by: "device d1",
        set_at: Date.UTC(2026, 11, 10, 12),
      },
      now,
    );
    expect(set).toBe("Set on Dec 10 from a paired device");
    expect(secretWords({ field: "token", scope: "node", required: true, set: false }, now)).toBe(
      "Not set: the plugin waits for it",
    );
  });

  test("papi9_permission_lines_fall_back_to_the_trust_summary_and_github_is_red", () => {
    const lines = permissionLines(
      plugin({
        summary: {
          ...(plugin().summary as NonNullable<PluginView["summary"]>),
          talks_to: ["**"],
          credentials: ["github"],
          reads: ["GITLAB_TOKEN"],
        },
      }),
    );
    expect(lines.map((l) => [l.text, l.risk])).toEqual([
      ["Talks to any public host", "high"],
      ["Reads the secret GITLAB_TOKEN", "normal"],
      ["Sends requests to GitHub as the node's sign-in", "high"],
      ["Receives run ids", "normal"],
    ]);
    expect(permissionsEditable(plugin())).toBe(false);
    const granted = plugin({
      permissions: [
        { key: "network:a", kind: "network", text: "Talks to a", risk: "normal" },
        { key: "write:docs", kind: "write", text: "Changes docs/**", risk: "high", off: true },
      ],
    });
    expect(permissionLines(granted)).toBe(granted.permissions as never);
    expect(permissionsEditable(granted)).toBe(true);
  });

  test("papi9_turning_a_permission_off_or_on_sends_every_key_that_is_off", () => {
    const lines = plugin({
      permissions: [
        { key: "network:a", kind: "network", text: "a", risk: "normal" },
        { key: "write:docs", kind: "write", text: "w", risk: "high", off: true },
      ],
    }).permissions as NonNullable<PluginView["permissions"]>;
    expect(offKeys(lines, "network:a", false)).toEqual(["network:a", "write:docs"]);
    expect(offKeys(lines, "write:docs", true)).toEqual([]);
  });

  test("papi9_update_grants_only_the_ticked_new_permissions", () => {
    const u: PluginUpdateView = {
      version: "1.5.0",
      changes: ["New tool: scan"],
      grown: [
        {
          key: "exec:semgrep",
          kind: "exec",
          text: "Runs semgrep scan …",
          risk: "high",
          need: "the tool scan",
        },
        { key: "network:b", kind: "network", text: "Talks to b", risk: "normal" },
      ],
    };
    expect(updateLabel(u, new Set())).toBe("Update to 1.5.0 without them");
    expect(updateLabel(u, new Set(["exec:semgrep"]))).toBe("Update to 1.5.0 with 1 of 2");
    expect(updateLabel(u, new Set(["exec:semgrep", "network:b"]))).toBe(
      "Update to 1.5.0 and allow them",
    );
    expect(updateLabel({ ...u, grown: [] }, new Set())).toBe("Update to 1.5.0");
    // A key the update does not offer is never sent.
    expect(allowedKeys(u, new Set(["exec:semgrep", "push"]))).toEqual(["exec:semgrep"]);
  });

  test("papi9_a_sign_in_names_who_asks_and_links_only_to_its_own_https_host", () => {
    const s = signIn();
    expect(signInButton(s, "gitlab")).toBe(
      "Sign in to GitLab account at gitlab.example.com for gitlab",
    );
    expect(canSignIn(s)).toBe(true);
    expect(canSignIn(signIn({ provider: "github" }))).toBe(false);
    expect(canSignIn(signIn({ flows: [] }))).toBe(false);
    expect(signInWords(signIn({ flows: [] }), 0)).toContain("later version");
    expect(signInWords(signIn({ signed_in: true, account: "ana" }), 0)).toBe("Signed in as ana");
    const flow = {
      state: "waiting" as const,
      plugin: "gitlab",
      host: "gitlab.example.com",
      user_code: "ABCD-EFGH",
      verification_uri: "https://gitlab.example.com/oauth/device",
      expires_at: 1,
    };
    expect(verificationLink(signIn({ flow }))).toBe("https://gitlab.example.com/oauth/device");
    // A sign-in that names no host offers no link: the page cannot tell where it leads.
    expect(verificationLink(signIn({ flow, hosts: [] }))).toBeUndefined();
    expect(
      verificationLink(
        signIn({ flow: { ...flow, verification_uri: "https://evil.example.net/x" } }),
      ),
    ).toBeUndefined();
    expect(
      verificationLink(signIn({ flow: { ...flow, verification_uri: "javascript:alert(1)" } })),
    ).toBeUndefined();
    expect(
      verificationLink(
        signIn({ flow: { ...flow, verification_uri: "http://gitlab.example.com/d" } }),
      ),
    ).toBeUndefined();
  });

  test("papi9_what_it_can_do_and_where_it_comes_from_read_as_words", () => {
    expect(canLines(plugin())).toEqual([
      "Brings tasks from a tracker: keeps labels, filters and sorts",
    ]);
    expect(pluginSource(plugin())).toBe("https://example.com/kodel-gitlab.git at 1111111");
    expect(pluginSource(plugin({ from: "builtin:github" }))).toBe("Built into Kodel");
  });
});

describe("plugin api 2, part 9: the client of the plugin's screen", () => {
  const recorder = () => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    const client = createNodeClient({
      baseUrl: "http://node.test",
      auth: { kind: "cookie" },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        calls.push({
          method: init?.method ?? "GET",
          path: url.pathname,
          body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        });
        const answer = url.pathname.endsWith("/auth")
          ? { ok: true, auth: auth() }
          : url.pathname.endsWith("/secrets")
            ? { ok: true, secret: { field: "token", scope: "node", required: true, set: true } }
            : url.pathname.endsWith("/start")
              ? { ok: true, flow: {} }
              : url.pathname.endsWith("/client")
                ? { ok: true, sign_in: signIn() }
                : url.pathname.endsWith("/update") || url.pathname.endsWith("/permissions")
                  ? { ok: true, plugin: plugin() }
                  : { ok: true, removed: true };
        return new Response(JSON.stringify(answer), {
          status: 200,
          headers: { "content-type": "application/json", "kodel-api": "1" },
        });
      },
    });
    return { client, calls };
  };

  test("papi9_secrets_and_sign_ins_go_to_the_routes_of_part2", async () => {
    const { client, calls } = recorder();
    const at = "/v1/projects/demo/plugins/gitlab";
    await client.pluginAuth("demo", "gitlab");
    const secret = await client.setPluginSecret("demo", "gitlab", "token", "glpat-1");
    await client.removePluginSecret("demo", "gitlab", "token");
    await client.startPluginSignIn("demo", "gitlab", "account");
    await client.signOutOfPlugin("demo", "gitlab", "account");
    await client.setPluginSignInClient("demo", "gitlab", "account", { client_id: null });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${at}/auth`,
      `POST ${at}/secrets`,
      `DELETE ${at}/secrets/token`,
      `POST ${at}/sign-ins/account/start`,
      `POST ${at}/sign-ins/account/sign-out`,
      `POST ${at}/sign-ins/account/client`,
    ]);
    // The value goes out once, in its own request; what comes back says it is set, never what it is.
    expect(calls[1]?.body).toEqual({ field: "token", value: "glpat-1" });
    expect(JSON.stringify(secret)).not.toContain("glpat-1");
    expect(calls[5]?.body).toEqual({ client_id: null });
  });

  test("papi9_update_and_permissions_send_the_persons_choice", async () => {
    const { client, calls } = recorder();
    await client.updatePluginTo("demo", "gitlab", { version: "1.5.0", allow: ["exec:semgrep"] });
    await client.setPluginPermissions("demo", "gitlab", ["write:docs"]);
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/v1/projects/demo/plugins/gitlab/update",
        body: { version: "1.5.0", allow: ["exec:semgrep"] },
      },
      {
        method: "POST",
        path: "/v1/projects/demo/plugins/gitlab/permissions",
        body: { off: ["write:docs"] },
      },
    ]);
  });
});
