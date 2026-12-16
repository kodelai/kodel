/**
 * The secrets and sign-ins of the plugins of api 2 on the node (docs/plans/plugin_api_design.md, sections 5, 6 and
 * 17): what the plugin runtime asks while a plugin works (`header`, `status`, `token`, `options`, `waits`), and what a
 * person does from the window or a terminal (set a secret, sign in, sign out, their own OAuth app).
 *
 * - A secret is an option field with `"secret": true`: one value for the node (`scope: node`, the default) or one per
 *   project (`scope: project`). The plugin gets it in `ctx.options`; its value is never shown back.
 * - A sign-in of `provider: oauth2` is run by the node with a flow it knows (the device flow today); the tokens are
 *   kept here and renewed before they expire. The plugin asks for a header (`fetch(url, { auth })`) or for the token
 *   itself (`ctx.auth.token`).
 * - A sign-in of `provider: github` is the node's own GitHub sign-in: the plugin never gets that token. The node adds
 *   the header to a request for a GitHub host and refuses any other.
 * - A required secret or sign-in that is not there keeps the plugin from starting (`waits`).
 *
 * The values reach the node's redaction through `values` (the node calls `changed` after every write).
 */
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  type AuthWait,
  authWaits,
  isGitHubRequest,
  PLUGIN_SECRET_MAX,
  type PluginAuthDecl,
  type PluginManifest,
  type PluginSignInsRecord,
  parseFrom,
  runnableFlows,
  type StoredSignIn,
  secretFields,
  secretScope,
  signInHosts,
  TOKEN_WORD,
} from "@kodel-ai/pipeline-core/plugins";
import { githubToken, readGitHubCredential } from "../github-credential";
import { nodeProjectOfFolder } from "../node-roots";
import { readProjectSettings } from "../project-settings";
import type { PluginPlace } from "./admin";
import { PluginAuthStore, pluginAuthValues } from "./auth-store";
import {
  type OAuthClient,
  pollDeviceToken,
  refreshToken,
  SLOW_DOWN_S,
  startDeviceFlow,
  type TokenGranted,
} from "./oauth";
import { inspectPlugin } from "./tree";

/** A token is renewed this long before it expires, so a call made with it has time to end. */
export const PLUGIN_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

export interface AuthStatus {
  signed_in: boolean;
  account?: string;
  /** ISO 8601. */
  expires_at?: string;
  scopes?: string[];
}

export interface SignInFlowView {
  state: "waiting" | "done" | "expired" | "denied" | "failed";
  /** The plugin that asks and the host the person signs in at: the window shows both on the button. */
  plugin: string;
  host: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  /** Milliseconds since the epoch. */
  expires_at: number;
  message?: string;
}

export interface SecretFieldView {
  field: string;
  title?: string;
  description?: string;
  scope: "node" | "project";
  required: boolean;
  set: boolean;
  set_by?: string;
  set_at?: number;
}

export interface SignInView {
  name: string;
  provider: string;
  title?: string;
  required: boolean;
  /** Why this kodel cannot use it (a provider it does not know). */
  disabled?: string;
  signed_in: boolean;
  account?: string;
  expires_at?: number;
  scopes?: string[];
  /** The flows of `flows` this kodel runs; empty: "signing in this way comes in a later version". */
  flows: string[];
  /** The hosts of the sign-in's addresses. */
  hosts: string[];
  /** The client id a sign-in uses: the person's own, else the manifest's. */
  client_id?: string;
  client_overridden: boolean;
  client_secret_set: boolean;
  flow?: SignInFlowView;
}

export interface PluginAuthView {
  plugin: string;
  secrets: SecretFieldView[];
  sign_ins: SignInView[];
  /** What keeps the plugin from starting in this project. */
  waits: AuthWait[];
}

/** A refusal a person's call gets, in the shape of the node's answers. */
export interface AuthFailure {
  ok: false;
  status: number;
  code: string;
  message: string;
}
export type AuthResult<T> = ({ ok: true } & T) | AuthFailure;

export interface PluginAuthOptions {
  base: string;
  /** The manifest of the plugin as it runs (or would run) in the project; undefined when there is none. */
  manifestOf: (plugin: string, project: string) => Promise<PluginManifest | undefined>;
  /** The fetch of the OAuth calls: the node's guarded fetch, as `host.fetch` uses. */
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The node's GitHub sign-in; its own credential under `base` when absent. */
  github?: {
    token: () => Promise<string | undefined>;
    account?: () => Promise<string | undefined>;
  };
  /** GitHub Enterprise hosts the node's GitHub sign-in is for, besides github.com. */
  githubHosts?: readonly string[];
  /** Called after every write of a secret or a token: the node redacts the new value at once. */
  changed?: () => Promise<void>;
}

export interface PluginAuth {
  /** The `Authorization` header of a request of the plugin with its sign-in `name` (`fetch(url, { auth })`). */
  header(
    plugin: string,
    project: string,
    name: string,
    url: string,
  ): Promise<{ authorization: string }>;
  status(plugin: string, project: string, name: string): Promise<AuthStatus>;
  /** A fresh token of an `oauth2` sign-in (`ctx.auth.token`); `opts` is a place for later refinements. */
  token(plugin: string, project: string, name: string, opts?: unknown): Promise<string>;
  /** `ctx.options`: the stored options, any secret in them dropped, with the secret fields of the project added. */
  options(
    plugin: string,
    project: string,
    stored: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  /** What keeps the plugin from starting in the project; empty when it may start. */
  waits(plugin: string, project: string): Promise<AuthWait[]>;
  /** Every secret and token value kept for plugins: what the node redacts. */
  values(): Promise<string[]>;

  // A person's calls (the window, a terminal); `by`: `local`, `terminal` or `device <id>`.
  view(plugin: string, project: string): Promise<AuthResult<{ auth: PluginAuthView }>>;
  setSecret(
    plugin: string,
    project: string,
    field: string,
    value: string,
    by: string,
  ): Promise<AuthResult<{ secret: SecretFieldView }>>;
  removeSecret(
    plugin: string,
    project: string,
    field: string,
  ): Promise<AuthResult<{ removed: boolean }>>;
  signIn(
    plugin: string,
    project: string,
    name: string,
    by: string,
  ): Promise<AuthResult<{ flow: SignInFlowView }>>;
  signOut(plugin: string, project: string, name: string): Promise<AuthResult<{ removed: boolean }>>;
  /** The person's own OAuth app for a sign-in; `null` for a key takes it away. */
  setClient(
    plugin: string,
    project: string,
    name: string,
    client: { client_id?: string | null; client_secret?: string | null },
    by: string,
  ): Promise<AuthResult<{ sign_in: SignInView }>>;
  /** Resolves when the sign-ins under way have ended; for tests. */
  settled(): Promise<void>;
}

const fail = (status: number, code: string, message: string): AuthFailure => ({
  ok: false,
  status,
  code,
  message,
});

/** The answer of a person's call for an error: a refusal with kodel's code, or the error itself. */
function failure(e: unknown): AuthFailure {
  if (e instanceof KodelError) {
    const status =
      e.code === "PLUGIN_NOT_FOUND"
        ? 404
        : e.code === "INVALID_ARGUMENTS" || e.code === "PLUGIN_INVALID"
          ? 422
          : e.code === "PLUGIN_PERMISSION_DENIED"
            ? 403
            : e.code === "UNSUPPORTED_FORMAT"
              ? 409
              : 502;
    return fail(status, e.code.toLowerCase(), e.message);
  }
  throw e;
}

const signedOut = (plugin: string, decl: PluginAuthDecl) =>
  new KodelError(
    "PLUGIN_SIGNED_OUT",
    `plugin "${plugin}": sign in to ${decl.title ?? decl.name} on the plugin's screen`,
    undefined,
    { plugin, sign_in: decl.name },
  );

interface Flow {
  generation: number;
  view: SignInFlowView;
  done: Promise<void>;
}

export function createPluginAuth(o: PluginAuthOptions): PluginAuth {
  const get = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const github = o.github ?? {
    token: () => githubToken(o.base).catch(() => undefined),
    account: async () => (await readGitHubCredential(o.base).catch(() => undefined))?.login,
  };
  const flows = new Map<string, Flow>();
  let generation = 0;
  const renewing = new Map<string, Promise<StoredSignIn | undefined>>();
  const changed = async () => {
    await o.changed?.().catch(() => undefined);
  };

  const manifest = async (plugin: string, project: string): Promise<PluginManifest> => {
    const m = await o.manifestOf(plugin, project);
    if (m === undefined) {
      throw new KodelError("PLUGIN_NOT_FOUND", `the project has no plugin "${plugin}"`);
    }
    if (m.api < 2) {
      throw new KodelError(
        "PLUGIN_INVALID",
        `plugin "${plugin}" is of api 1: its secrets are the project's secrets by the names of its env`,
      );
    }
    return m;
  };

  const declOf = (m: PluginManifest, name: string): PluginAuthDecl => {
    const decl = (m.auth ?? []).find((a) => a.name === name);
    if (decl === undefined) {
      throw new KodelError(
        "PLUGIN_INVALID",
        `plugin "${m.id}" declares no sign-in ${JSON.stringify(name)} in auth`,
        undefined,
        { plugin: m.id },
      );
    }
    if (decl.disabled !== undefined) {
      throw new KodelError(
        "PLUGIN_INVALID",
        `plugin "${m.id}": this kodel cannot use sign-in ${name}: ${decl.disabled}`,
        undefined,
        { plugin: m.id },
      );
    }
    return decl;
  };

  const clientOf = (decl: PluginAuthDecl, r: PluginSignInsRecord): OAuthClient | undefined => {
    const own = r.clients[decl.name];
    const id = own?.client_id ?? decl.client_id;
    if (id === undefined) return undefined;
    return {
      client_id: id,
      ...(own?.client_secret === undefined ? {} : { client_secret: own.client_secret }),
    };
  };

  const expired = (s: StoredSignIn, at: number) => s.expires_at !== undefined && at >= s.expires_at;
  const due = (s: StoredSignIn, at: number) =>
    s.expires_at !== undefined && at >= s.expires_at - PLUGIN_TOKEN_REFRESH_MARGIN_MS;

  const fromGrant = (
    t: TokenGranted,
    decl: PluginAuthDecl,
    client: OAuthClient,
    before: StoredSignIn | undefined,
    by: string,
    at: number,
  ): StoredSignIn => {
    const refresh = t.refresh_token ?? before?.refresh_token;
    return {
      access_token: t.access_token,
      token_type: t.token_type,
      ...(refresh === undefined ? {} : { refresh_token: refresh }),
      ...(t.expires_in === undefined ? {} : { expires_at: at + t.expires_in * 1000 }),
      scopes: t.scopes ?? before?.scopes ?? decl.scopes ?? [],
      ...(before?.account === undefined ? {} : { account: before.account }),
      client_id: client.client_id,
      token_url: decl.token_url ?? "",
      set_by: before?.set_by ?? by,
      set_at: before?.set_at ?? at,
    };
  };

  /** Renew the tokens under the file's lock; what is kept after it (undefined: signed out or expired for good). */
  const renew = async (plugin: string, decl: PluginAuthDecl): Promise<StoredSignIn | undefined> => {
    const store = new PluginAuthStore(o.base, plugin);
    let wrote = false;
    const result = await store.changeSignIns(async (r) => {
      const kept = r.sign_ins[decl.name];
      if (kept === undefined) return { value: undefined, write: false };
      // Another process may have renewed it while this one waited for the lock.
      if (!due(kept, now())) return { value: kept, write: false };
      const client = clientOf(decl, r);
      const usable =
        kept.refresh_token !== undefined &&
        client !== undefined &&
        client.client_id === kept.client_id &&
        kept.token_url === decl.token_url;
      const renewed = usable
        ? await refreshToken(kept.token_url, client, kept.refresh_token as string, get)
        : undefined;
      if (renewed === undefined || client === undefined) {
        return { value: expired(kept, now()) ? undefined : kept, write: false };
      }
      const next = fromGrant(renewed, decl, client, kept, kept.set_by, now());
      r.sign_ins[decl.name] = next;
      wrote = true;
      return { value: next, write: true };
    });
    if (wrote) await changed();
    return result;
  };

  /** The tokens of an `oauth2` sign-in, renewed first when they are about to expire; undefined: signed out. */
  const current = async (
    plugin: string,
    decl: PluginAuthDecl,
  ): Promise<StoredSignIn | undefined> => {
    const kept = (await new PluginAuthStore(o.base, plugin).readSignIns()).sign_ins[decl.name];
    if (kept === undefined) return undefined;
    if (kept.token_url !== decl.token_url) return undefined; // the manifest now names another service
    if (!due(kept, now())) return kept;
    const key = `${plugin}\u0000${decl.name}`;
    let running = renewing.get(key);
    if (running === undefined) {
      running = renew(plugin, decl).finally(() => renewing.delete(key));
      renewing.set(key, running);
    }
    const after = await running;
    return after !== undefined && !expired(after, now()) ? after : undefined;
  };

  const tokenType = (t: string) => (t.toLowerCase() === "bearer" ? "Bearer" : t);

  const secretValues = async (
    plugin: string,
    project: string,
    m: PluginManifest,
  ): Promise<Record<string, string>> => {
    const record = await new PluginAuthStore(o.base, plugin).readSecrets();
    const out: Record<string, string> = {};
    for (const field of secretFields(m.options)) {
      const kept =
        secretScope(m, field) === "project"
          ? record.projects[project]?.[field]
          : record.node[field];
      if (kept !== undefined) out[field] = kept.value;
    }
    return out;
  };

  const signedInTo = async (plugin: string, decl: PluginAuthDecl): Promise<boolean> => {
    if (decl.disabled !== undefined) return false;
    if (decl.provider === "github") return (await github.token()) !== undefined;
    if (decl.provider === "oauth2") return (await current(plugin, decl)) !== undefined;
    return false;
  };

  const waitsOf = async (plugin: string, project: string, m: PluginManifest) => {
    const set = await secretValues(plugin, project, m);
    const signed = new Map<string, boolean>();
    for (const decl of m.auth ?? []) {
      if (decl.required) signed.set(decl.name, await signedInTo(plugin, decl));
    }
    return authWaits(m, {
      secretSet: (field) => Object.hasOwn(set, field),
      signedIn: (name) => signed.get(name) === true,
    });
  };

  const statusOf = async (plugin: string, decl: PluginAuthDecl): Promise<AuthStatus> => {
    if (decl.provider === "github") {
      const token = await github.token();
      if (token === undefined) return { signed_in: false };
      const account = await github.account?.();
      return { signed_in: true, ...(account === undefined ? {} : { account }) };
    }
    const kept = await current(plugin, decl);
    if (kept === undefined) return { signed_in: false };
    return {
      signed_in: true,
      ...(kept.account === undefined ? {} : { account: kept.account }),
      ...(kept.expires_at === undefined
        ? {}
        : { expires_at: new Date(kept.expires_at).toISOString() }),
      scopes: kept.scopes,
    };
  };

  const secretViews = async (
    plugin: string,
    project: string,
    m: PluginManifest,
  ): Promise<SecretFieldView[]> => {
    const record = await new PluginAuthStore(o.base, plugin).readSecrets();
    const required = new Set(m.options?.required ?? []);
    return secretFields(m.options).map((field) => {
      const prop = m.options?.properties[field];
      const scope = secretScope(m, field) ?? "node";
      const kept = scope === "project" ? record.projects[project]?.[field] : record.node[field];
      return {
        field,
        ...(prop?.title === undefined ? {} : { title: prop.title }),
        ...(prop?.description === undefined ? {} : { description: prop.description }),
        scope,
        required: required.has(field),
        set: kept !== undefined,
        ...(kept === undefined ? {} : { set_by: kept.set_by, set_at: kept.set_at }),
      };
    });
  };

  const signInView = async (plugin: string, decl: PluginAuthDecl): Promise<SignInView> => {
    const record = await new PluginAuthStore(o.base, plugin).readSignIns();
    const own = record.clients[decl.name];
    const flow = flows.get(`${plugin}\u0000${decl.name}`);
    const status = decl.disabled === undefined ? await statusOf(plugin, decl) : undefined;
    const kept = record.sign_ins[decl.name];
    const clientId = own?.client_id ?? decl.client_id;
    return {
      name: decl.name,
      provider: decl.provider,
      ...(decl.title === undefined ? {} : { title: decl.title }),
      required: decl.required,
      ...(decl.disabled === undefined ? {} : { disabled: decl.disabled }),
      signed_in: status?.signed_in === true,
      ...(status?.account === undefined ? {} : { account: status.account }),
      ...(status?.signed_in === true && kept?.expires_at !== undefined
        ? { expires_at: kept.expires_at }
        : {}),
      ...(status?.scopes === undefined ? {} : { scopes: status.scopes }),
      flows: runnableFlows(decl),
      hosts: decl.provider === "github" ? ["github.com"] : signInHosts(decl),
      ...(decl.provider === "oauth2" && clientId !== undefined ? { client_id: clientId } : {}),
      client_overridden: own?.client_id !== undefined,
      client_secret_set: own?.client_secret !== undefined,
      ...(flow === undefined ? {} : { flow: { ...flow.view } }),
    };
  };

  /** Poll until the service says yes or no, or the code expires; `view` says how it went. */
  async function poll(
    mine: Flow,
    plugin: string,
    decl: PluginAuthDecl,
    client: OAuthClient,
    deviceCode: string,
    first: number,
    by: string,
  ): Promise<void> {
    let interval = first;
    const live = () => flows.get(`${plugin}\u0000${decl.name}`) === mine;
    const end = (state: SignInFlowView["state"], message?: string) => {
      if (!live()) return;
      mine.view.state = state;
      if (message !== undefined) mine.view.message = message;
    };
    for (;;) {
      await sleep(Math.max(interval, 1) * 1000);
      if (!live()) return;
      if (now() >= mine.view.expires_at) return end("expired", "the code expired: start again");
      const answer = await pollDeviceToken(decl, client, deviceCode, get);
      if (!live()) return;
      switch (answer.kind) {
        case "pending":
          continue;
        case "slow_down":
          interval = answer.interval ?? interval + SLOW_DOWN_S;
          continue;
        case "denied":
          return end("denied", "the sign-in was cancelled on the service");
        case "expired":
          return end("expired", "the code expired: start again");
        case "failed":
          return end("failed", answer.message);
        case "granted": {
          const at = now();
          await new PluginAuthStore(o.base, plugin).changeSignIns((r) => {
            r.sign_ins[decl.name] = fromGrant(answer.token, decl, client, undefined, by, at);
            return { value: undefined, write: true };
          });
          await changed();
          return end("done");
        }
      }
    }
  }

  const guarded = async <T>(work: () => Promise<AuthResult<T>>): Promise<AuthResult<T>> => {
    try {
      return await work();
    } catch (e) {
      return failure(e);
    }
  };

  const fieldOf = (m: PluginManifest, field: string): "node" | "project" => {
    const scope = secretScope(m, field);
    if (scope === undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `${JSON.stringify(field)} is not a secret field of plugin "${m.id}"`,
      );
    }
    return scope;
  };

  return {
    async header(plugin, project, name, url) {
      const m = await manifest(plugin, project);
      const decl = declOf(m, name);
      if (decl.provider === "github") {
        if (!isGitHubRequest(url, o.githubHosts)) {
          throw new KodelError(
            "PLUGIN_PERMISSION_DENIED",
            `plugin "${plugin}": the node's GitHub sign-in goes to GitHub's hosts only, not to ${hostOf(url)}`,
            undefined,
            { plugin, sign_in: name },
          );
        }
        const token = await github.token();
        if (token === undefined) throw signedOut(plugin, decl);
        return { authorization: `Bearer ${token}` };
      }
      const kept = await current(plugin, decl);
      if (kept === undefined) throw signedOut(plugin, decl);
      return { authorization: `${tokenType(kept.token_type)} ${kept.access_token}` };
    },

    async status(plugin, project, name) {
      const m = await manifest(plugin, project);
      return statusOf(plugin, declOf(m, name));
    },

    async token(plugin, project, name) {
      const m = await manifest(plugin, project);
      const decl = declOf(m, name);
      if (decl.provider !== "oauth2") {
        throw new KodelError(
          "PLUGIN_PERMISSION_DENIED",
          `plugin "${plugin}": the token of sign-in ${name} is the node's and is never given to a plugin; use fetch(url, { auth: "${name}" })`,
          undefined,
          { plugin, sign_in: name },
        );
      }
      const kept = await current(plugin, decl);
      if (kept === undefined) throw signedOut(plugin, decl);
      return kept.access_token;
    },

    async options(plugin, project, stored) {
      const m = await manifest(plugin, project);
      const secrets = new Set(secretFields(m.options));
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(stored)) if (!secrets.has(k)) out[k] = v;
      return { ...out, ...(await secretValues(plugin, project, m)) };
    },

    async waits(plugin, project) {
      return waitsOf(plugin, project, await manifest(plugin, project));
    },

    values: () => pluginAuthValues(o.base),

    view: (plugin, project) =>
      guarded(async () => {
        const m = await manifest(plugin, project);
        const sign_ins: SignInView[] = [];
        for (const decl of m.auth ?? []) sign_ins.push(await signInView(plugin, decl));
        return {
          ok: true,
          auth: {
            plugin,
            secrets: await secretViews(plugin, project, m),
            sign_ins,
            waits: await waitsOf(plugin, project, m),
          },
        };
      }),

    setSecret: (plugin, project, field, value, by) =>
      guarded(async () => {
        const m = await manifest(plugin, project);
        const scope = fieldOf(m, field);
        if (value === "" || value.length > PLUGIN_SECRET_MAX || /[\r\n\0]/.test(value)) {
          return fail(
            422,
            "invalid_arguments",
            `the value of ${field} must be one line of at most ${PLUGIN_SECRET_MAX} characters`,
          );
        }
        const at = now();
        await new PluginAuthStore(o.base, plugin).changeSecrets((r) => {
          const entry = { value, set_by: by, set_at: at };
          if (scope === "project") r.projects[project] = { ...r.projects[project], [field]: entry };
          else r.node[field] = entry;
        });
        await changed();
        const view = (await secretViews(plugin, project, m)).find((s) => s.field === field);
        return { ok: true, secret: view as SecretFieldView };
      }),

    removeSecret: (plugin, project, field) =>
      guarded(async () => {
        const m = await manifest(plugin, project);
        const scope = fieldOf(m, field);
        const removed = await new PluginAuthStore(o.base, plugin).changeSecrets((r) => {
          if (scope === "project") {
            const had = r.projects[project]?.[field] !== undefined;
            if (had) delete r.projects[project]?.[field];
            return had;
          }
          const had = r.node[field] !== undefined;
          delete r.node[field];
          return had;
        });
        await changed();
        return { ok: true, removed };
      }),

    signIn: (plugin, project, name, by) =>
      guarded(async () => {
        const m = await manifest(plugin, project);
        const decl = declOf(m, name);
        if (decl.provider === "github") {
          return fail(
            409,
            "github_sign_in",
            "this is the node's GitHub sign-in: connect GitHub in the node's settings",
          );
        }
        if (!runnableFlows(decl).includes("device")) {
          return fail(
            422,
            "flow_unsupported",
            "signing in this way comes in a later version of kodel",
          );
        }
        const key = `${plugin}\u0000${name}`;
        const running = flows.get(key);
        if (running?.view.state === "waiting" && now() < running.view.expires_at) {
          return { ok: true, flow: { ...running.view } };
        }
        const client = clientOf(decl, await new PluginAuthStore(o.base, plugin).readSignIns());
        if (client === undefined) {
          return fail(
            422,
            "no_client_id",
            `sign-in ${name} has no client id: set the client id of your OAuth app for it`,
          );
        }
        const started = await startDeviceFlow(decl, client, get);
        generation += 1;
        const flow: Flow = {
          generation,
          view: {
            state: "waiting",
            plugin,
            host: new URL(decl.device_url as string).hostname,
            user_code: started.user_code,
            verification_uri: started.verification_uri,
            ...(started.verification_uri_complete === undefined
              ? {}
              : { verification_uri_complete: started.verification_uri_complete }),
            expires_at: now() + started.expires_in * 1000,
          },
          done: Promise.resolve(),
        };
        flows.set(key, flow);
        flow.done = poll(
          flow,
          plugin,
          decl,
          client,
          started.device_code,
          started.interval,
          by,
        ).catch(() => {
          if (flows.get(key) === flow) {
            flow.view.state = "failed";
            flow.view.message = "the node could not keep the sign-in";
          }
        });
        return { ok: true, flow: { ...flow.view } };
      }),

    signOut: (plugin, project, name) =>
      guarded(async () => {
        const m = await manifest(plugin, project);
        const decl = declOf(m, name);
        if (decl.provider === "github") {
          return fail(
            409,
            "github_sign_in",
            "this is the node's GitHub sign-in: disconnect GitHub in the node's settings",
          );
        }
        flows.delete(`${plugin}\u0000${name}`);
        const removed = await new PluginAuthStore(o.base, plugin).changeSignIns((r) => {
          const had = r.sign_ins[name] !== undefined;
          delete r.sign_ins[name];
          return { value: had, write: had };
        });
        await changed();
        return { ok: true, removed };
      }),

    setClient: (plugin, project, name, client, by) =>
      guarded(async () => {
        const m = await manifest(plugin, project);
        const decl = declOf(m, name);
        if (decl.provider !== "oauth2") {
          return fail(422, "invalid_arguments", `sign-in ${name} is not the plugin's own OAuth`);
        }
        for (const v of [client.client_id, client.client_secret]) {
          if (typeof v === "string" && !TOKEN_WORD.test(v)) {
            return fail(422, "invalid_arguments", "a client id or secret is one word of text");
          }
        }
        const at = now();
        await new PluginAuthStore(o.base, plugin).changeSignIns((r) => {
          const before = r.clients[name];
          const pick = (given: string | null | undefined, kept: string | undefined) =>
            given === undefined ? kept : given === null ? undefined : given;
          const id = pick(client.client_id, before?.client_id);
          const secret = pick(client.client_secret, before?.client_secret);
          if (id === undefined && secret === undefined) delete r.clients[name];
          else {
            r.clients[name] = {
              ...(id === undefined ? {} : { client_id: id }),
              ...(secret === undefined ? {} : { client_secret: secret }),
              set_by: by,
              set_at: at,
            };
          }
          return { value: undefined, write: true };
        });
        await changed();
        return { ok: true, sign_in: await signInView(plugin, decl) };
      }),

    settled: async () => {
      await Promise.all([...flows.values()].map((f) => f.done));
    },
  };
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "an address that is not one";
  }
};

/** The two methods a plugin calls Kodel back with for its sign-ins (`ctx.auth`). */
export const AUTH_HOST_METHODS = ["host.auth.status", "host.auth.token"] as const;
export type AuthHostMethod = (typeof AUTH_HOST_METHODS)[number];

/**
 * The node's answer to `host.auth.status` (`{ name }` → `AuthStatus`) and `host.auth.token` (`{ name, opts? }` →
 * `{ token }`) of the plugin's process. A refusal is a `KodelError` (`PLUGIN_SIGNED_OUT`, `PLUGIN_PERMISSION_DENIED`,
 * `PLUGIN_INVALID`): the runtime answers it as an RPC error with `data.code`.
 */
export async function answerAuthCall(
  auth: PluginAuth,
  plugin: string,
  project: string,
  method: string,
  params: unknown,
): Promise<AuthStatus | { token: string }> {
  const p = (typeof params === "object" && params !== null ? params : {}) as {
    name?: unknown;
    opts?: unknown;
  };
  if (typeof p.name !== "string" || p.name === "") {
    throw new KodelError("PLUGIN_INVALID", `${method} needs the name of a sign-in`);
  }
  if (method === "host.auth.status") return auth.status(plugin, project, p.name);
  if (method === "host.auth.token") {
    return { token: await auth.token(plugin, project, p.name, p.opts) };
  }
  throw new KodelError("PLUGIN_INVALID", `${method} is not a method of kodel`);
}

/**
 * The key of a project in the secrets of its plugins: its id in the node's registry, else (a checkout the node does
 * not serve) its folder relative to the base.
 */
export async function pluginProjectKey(place: PluginPlace): Promise<string> {
  return (await nodeProjectOfFolder(place.home.folder))?.id ?? place.project;
}

/** The manifest of a task source's plugin of the project, read as data from its source (no code runs). */
export async function sourceManifestOf(
  place: PluginPlace,
  plugin: string,
): Promise<PluginManifest | undefined> {
  const source = (await readProjectSettings(place.home)).tasks.sources.find(
    (s) => s.kind === `plugin:${plugin}` && s.from !== undefined,
  );
  if (source?.from === undefined) return undefined;
  return (await inspectPlugin(place.store.sourceDir(plugin, parseFrom(source.from)), plugin))
    .manifest;
}
