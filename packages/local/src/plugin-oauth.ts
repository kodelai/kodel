/**
 * The sign-ins of plugins (TASK-DRME): a plugin names a service's OAuth in its manifest (`oauth`), the person signs in
 * to it from the window, and the node keeps the tokens here, as it keeps its GitHub sign-in
 * (`github-credential.ts`): `<base>/secrets/node/oauth/<plugin>.<name>.<hash>.json`, mode 0600, outside every
 * repository and the history base. The hash is of the service's addresses, so a plugin of the same id that names
 * another service never reads this one's tokens. The token is never shown; the plugin asks for it at each call
 * (`host.credentials.get`) and is given one renewed first when it is about to expire.
 *
 * The node is a public client: it registers itself with the service (RFC 7591) once for each address it is called
 * back at, and signs in with the authorization code and PKCE (S256).
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import type { PluginOAuth } from "@kodel-ai/pipeline-core/plugins";

export const PLUGIN_OAUTH_VERSION = 1;

export interface PluginOAuthRecord {
  plugin: string;
  name: string;
  /** The service's addresses it was given by; a record of others is not this sign-in's. */
  authorize: string;
  token_url: string;
  client_id: string;
  redirect_uri: string;
  /** What the service granted, as it said it. */
  scope: string;
  token: string;
  expires_at?: number;
  refresh_token?: string;
  refresh_expires_at?: number;
  /** Who signed in: `local` or `device <id>`. */
  set_by: string;
  set_at: number;
}

/** What may be shown of a sign-in: everything but its tokens. */
export type PluginOAuthView = Omit<PluginOAuthRecord, "token" | "refresh_token">;

export const pluginOAuthDir = (base: string): string => join(base, "secrets", "node", "oauth");

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const serviceKey = (spec: Pick<PluginOAuth, "authorize" | "token">) =>
  sha(`${spec.authorize}\n${spec.token}`).slice(0, 12);

export function pluginOAuthFile(
  base: string,
  plugin: string,
  name: string,
  spec: PluginOAuth,
): string {
  return join(pluginOAuthDir(base), `${plugin}.${name}.${serviceKey(spec)}.json`);
}

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
const time = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function decode(raw: unknown): PluginOAuthRecord {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.v !== PLUGIN_OAUTH_VERSION) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      typeof r.v === "number" && r.v > PLUGIN_OAUTH_VERSION
        ? "a plugin's sign-in was written by a newer kodel: upgrade kodel"
        : "a plugin's sign-in cannot be read",
    );
  }
  const need = [
    "plugin",
    "name",
    "authorize",
    "token_url",
    "client_id",
    "redirect_uri",
    "token",
    "set_by",
  ] as const;
  for (const key of need) {
    if (str(r[key]) === undefined) {
      throw new KodelError("UNSUPPORTED_FORMAT", `a plugin's sign-in has no ${key}`);
    }
  }
  if (time(r.set_at) === undefined) {
    throw new KodelError("UNSUPPORTED_FORMAT", "a plugin's sign-in has no set_at");
  }
  const expiresAt = time(r.expires_at);
  const refresh = str(r.refresh_token);
  const refreshAt = time(r.refresh_expires_at);
  return {
    plugin: r.plugin as string,
    name: r.name as string,
    authorize: r.authorize as string,
    token_url: r.token_url as string,
    client_id: r.client_id as string,
    redirect_uri: r.redirect_uri as string,
    scope: typeof r.scope === "string" ? r.scope : "",
    token: r.token as string,
    set_by: r.set_by as string,
    set_at: r.set_at as number,
    ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
    ...(refresh === undefined ? {} : { refresh_token: refresh }),
    ...(refreshAt === undefined ? {} : { refresh_expires_at: refreshAt }),
  };
}

async function readFileOf(file: string): Promise<PluginOAuthRecord | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new KodelError("UNSUPPORTED_FORMAT", "a plugin's sign-in is not JSON");
  }
  return decode(raw);
}

/** The sign-in of a plugin's credential, or undefined when the person has not signed in (or to another service). */
export async function readPluginOAuth(
  base: string,
  plugin: string,
  name: string,
  spec: PluginOAuth,
): Promise<PluginOAuthRecord | undefined> {
  const r = await readFileOf(pluginOAuthFile(base, plugin, name, spec));
  if (r === undefined || r.authorize !== spec.authorize || r.token_url !== spec.token) {
    return undefined;
  }
  return r;
}

/** Changes a person made in this process (a sign-in, a sign-out), per file: a renewal begun before one writes nothing. */
const changes = new Map<string, number>();
const changeOf = (file: string) => changes.get(file) ?? 0;
const bump = (file: string) => {
  const next = changeOf(file) + 1;
  changes.set(file, next);
  return next;
};

async function writeRecord(
  file: string,
  record: PluginOAuthRecord,
  still: () => boolean = () => true,
): Promise<boolean> {
  await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tmp, `${JSON.stringify({ v: PLUGIN_OAUTH_VERSION, ...record })}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    await chmod(tmp, 0o600);
    if (!still()) return false;
    await rename(tmp, file);
    return true;
  } finally {
    await rm(tmp, { force: true });
  }
}

/** A person's sign-in: the one from now on, whatever a renewal in flight would have written. */
export async function writePluginOAuth(
  base: string,
  spec: PluginOAuth,
  record: PluginOAuthRecord,
): Promise<void> {
  const file = pluginOAuthFile(base, record.plugin, record.name, spec);
  bump(file);
  await writeRecord(file, record);
}

/** A person's sign-out; whether there was a sign-in. The service is asked to revoke the tokens when it can. */
export async function removePluginOAuth(
  base: string,
  plugin: string,
  name: string,
  spec: PluginOAuth,
  o: PluginOAuthCallOptions = {},
): Promise<boolean> {
  const file = pluginOAuthFile(base, plugin, name, spec);
  bump(file);
  // A renewal of any process of the node holds the lock beside the file and writes under it: the sign-out waits for
  // it, so the tokens it read are the last ones, and nothing writes them back after (a renewal checks the file still
  // holds the token it renewed). Past the wait the file is removed all the same.
  await mkdir(pluginOAuthDir(base), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const locked = await takeLock(lock, sleep);
  let had: PluginOAuthRecord | undefined;
  try {
    had = await readPluginOAuth(base, plugin, name, spec).catch(() => undefined);
    await rm(file, { force: true });
  } finally {
    if (locked) await rm(lock, { recursive: true, force: true });
  }
  if (had !== undefined && spec.revoke !== undefined) {
    for (const token of [had.refresh_token, had.token]) {
      if (token === undefined) continue;
      await post(spec.revoke, { token, client_id: had.client_id }, o).catch(() => undefined);
    }
  }
  return had !== undefined;
}

const CLIENTS_FILE = "clients.json";

/** Every token the node keeps for plugins: the node redacts them from all it writes. */
export async function pluginOAuthTokens(base: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(pluginOAuthDir(base));
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const n of names.filter((x) => x.endsWith(".json") && x !== CLIENTS_FILE)) {
    const r = await readFileOf(join(pluginOAuthDir(base), n)).catch(() => undefined);
    if (r === undefined) continue;
    out.push(r.token);
    if (r.refresh_token !== undefined) out.push(r.refresh_token);
  }
  return out;
}

// ── talking to the service ───────────────────────────────────────────────────

export interface PluginOAuthCallOptions {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const CALL_TIMEOUT_MS = 15_000;
const WORD = /^[\x21-\x7e]{1,4096}$/;

async function post(
  url: string,
  body: Record<string, unknown>,
  o: PluginOAuthCallOptions,
  json = false,
): Promise<{ status: number; body: unknown }> {
  const response = await (o.fetch ?? fetch)(url, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": json ? "application/json" : "application/x-www-form-urlencoded",
      "user-agent": "kodel",
    },
    body: json
      ? JSON.stringify(body)
      : new URLSearchParams(body as Record<string, string>).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    parsed = undefined;
  }
  return { status: response.status, body: parsed };
}

/** The client ids the node was given, by service and callback address; none when the file is missing or unreadable. */
async function readClients(file: string): Promise<Record<string, string>> {
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as {
      v?: number;
      clients?: Record<string, string>;
    };
    if (raw.v === 1 && raw.clients !== undefined) return raw.clients;
  } catch {
    // none yet
  }
  return {};
}

/**
 * The client id to sign in with at `redirectUri`: the manifest's, or the one the service gave the node when it
 * registered for that address (kept, so a client is registered once per address), or a new registration.
 */
export async function pluginOAuthClient(
  base: string,
  spec: PluginOAuth,
  redirectUri: string,
  o: PluginOAuthCallOptions = {},
): Promise<string> {
  if (spec.client_id !== undefined) return spec.client_id;
  if (spec.register === undefined) {
    throw new KodelError("PLUGIN_INVALID", "the sign-in names no way to register");
  }
  const file = join(pluginOAuthDir(base), CLIENTS_FILE);
  const kept = await readClients(file);
  const key = sha(`${spec.register}\n${redirectUri}`);
  const known = kept[key];
  if (known !== undefined) return known;
  let answer: { status: number; body: unknown };
  try {
    // Registration takes JSON (RFC 7591): its lists do not fit a form.
    answer = await post(
      spec.register,
      {
        client_name: "Kodel",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      o,
      true,
    );
  } catch {
    throw new KodelError(
      "PLUGIN_FAILED",
      "the service of the sign-in cannot be reached to register the node",
    );
  }
  const id = (answer.body as { client_id?: unknown } | undefined)?.client_id;
  if (answer.status >= 300 || typeof id !== "string" || !WORD.test(id) || id.length > 256) {
    throw new KodelError(
      "PLUGIN_FAILED",
      `the service refused to register the node (${answer.status})`,
    );
  }
  // Another registration may have written since the file was read: it is read again under a lock and the two merged.
  await mkdir(pluginOAuthDir(base), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const locked = await takeLock(
    lock,
    o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
  );
  try {
    const now = await readClients(file);
    now[key] = id;
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    await writeFile(tmp, `${JSON.stringify({ v: 1, clients: now })}\n`, { mode: 0o600 });
    await rename(tmp, file);
  } finally {
    if (locked) await rm(lock, { recursive: true, force: true });
  }
  return id;
}

/** A PKCE pair (RFC 7636, S256). */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** The address the person's browser opens to sign in. */
export function authorizeUrl(
  spec: PluginOAuth,
  p: { clientId: string; redirectUri: string; state: string; challenge: string },
): string {
  const url = new URL(spec.authorize);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", p.clientId);
  url.searchParams.set("redirect_uri", p.redirectUri);
  url.searchParams.set("scope", spec.scopes.join(" "));
  url.searchParams.set("state", p.state);
  url.searchParams.set("code_challenge", p.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.href;
}

export interface PluginOAuthPair {
  token: string;
  scope?: string;
  expires_at?: number;
  refresh_token?: string;
  refresh_expires_at?: number;
}

const seconds = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v * 1000 : undefined;

function pairOf(body: unknown, at: number): PluginOAuthPair | undefined {
  const a = (body ?? {}) as Record<string, unknown>;
  if (typeof a.access_token !== "string" || !WORD.test(a.access_token)) return undefined;
  const expiresIn = seconds(a.expires_in);
  const refreshIn = seconds(a.refresh_token_expires_in);
  const refresh =
    typeof a.refresh_token === "string" && WORD.test(a.refresh_token) ? a.refresh_token : undefined;
  return {
    token: a.access_token,
    ...(typeof a.scope === "string" ? { scope: a.scope.slice(0, 1024) } : {}),
    ...(expiresIn === undefined ? {} : { expires_at: at + expiresIn }),
    ...(refresh === undefined ? {} : { refresh_token: refresh }),
    ...(refresh === undefined || refreshIn === undefined
      ? {}
      : { refresh_expires_at: at + refreshIn }),
  };
}

/** Trade the code the service sent back for the tokens; refused with the service's error code, never its text. */
export async function exchangePluginOAuthCode(
  spec: PluginOAuth,
  p: { clientId: string; redirectUri: string; code: string; verifier: string },
  o: PluginOAuthCallOptions = {},
): Promise<PluginOAuthPair> {
  let answer: { status: number; body: unknown };
  try {
    answer = await post(
      spec.token,
      {
        grant_type: "authorization_code",
        code: p.code,
        redirect_uri: p.redirectUri,
        client_id: p.clientId,
        code_verifier: p.verifier,
      },
      o,
    );
  } catch {
    throw new KodelError("PLUGIN_FAILED", "the service of the sign-in cannot be reached");
  }
  const pair = answer.status < 300 ? pairOf(answer.body, (o.now ?? Date.now)()) : undefined;
  if (pair === undefined) {
    const code = (answer.body as { error?: unknown } | undefined)?.error;
    const said =
      typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : `answer ${answer.status}`;
    throw new KodelError("PLUGIN_FAILED", `the service did not give a token (${said})`);
  }
  return pair;
}

// ── the token for a call ─────────────────────────────────────────────────────

/** A token is renewed this long before it expires: a call made with it has time to end. */
export const PLUGIN_OAUTH_REFRESH_MARGIN_MS = 10 * 60_000;
const LOCK_WAIT_MS = 20_000;
const LOCK_STALE_MS = 60_000;

export function pluginOAuthDue(r: PluginOAuthRecord, now: number): boolean {
  return (
    r.expires_at !== undefined &&
    r.refresh_token !== undefined &&
    now >= r.expires_at - PLUGIN_OAUTH_REFRESH_MARGIN_MS &&
    (r.refresh_expires_at === undefined || now < r.refresh_expires_at)
  );
}

/** One renewal at a time in a process: a refresh token that rotates works once. */
const renewing = new Map<string, Promise<string | undefined>>();
type Renewed = () => void | Promise<void>;
const renewedListeners = new Set<Renewed>();

/** Called after this process renewed a plugin's token (the node redacts the new one); gives the call that stops it. */
export function onPluginOAuthRenewed(listener: Renewed): () => void {
  renewedListeners.add(listener);
  return () => renewedListeners.delete(listener);
}

/**
 * The token of a plugin's sign-in for a call, renewed first when it is about to expire; undefined when the person has
 * not signed in. When the service refuses the renewal or cannot be reached, the token kept is given as it is: the call
 * then says the service refused it, and the person signs in again.
 */
export async function pluginOAuthToken(
  base: string,
  plugin: string,
  name: string,
  spec: PluginOAuth,
  o: PluginOAuthCallOptions = {},
): Promise<string | undefined> {
  const now = o.now ?? Date.now;
  const kept = await readPluginOAuth(base, plugin, name, spec).catch(() => undefined);
  if (kept === undefined) return undefined;
  if (!pluginOAuthDue(kept, now())) return kept.token;
  const file = pluginOAuthFile(base, plugin, name, spec);
  let running = renewing.get(file);
  if (running === undefined) {
    running = renewLocked(file, spec, o).finally(() => renewing.delete(file));
    renewing.set(file, running);
  }
  return running;
}

async function takeLock(lock: string, sleep: (ms: number) => Promise<void>): Promise<boolean> {
  const started = Date.now();
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const since = await stat(lock).then(
        (s) => Date.now() - s.mtimeMs,
        () => 0,
      );
      if (since > LOCK_STALE_MS) {
        await rm(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - started > LOCK_WAIT_MS) return false;
      await sleep(200);
    }
  }
}

async function renewLocked(
  file: string,
  spec: PluginOAuth,
  o: PluginOAuthCallOptions,
): Promise<string | undefined> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const lock = `${file}.lock`;
  // Other processes of the node (a command, a plugin's check) renew under the same lock.
  if (!(await takeLock(lock, sleep))) {
    return (await readFileOf(file).catch(() => undefined))?.token;
  }
  try {
    const before = changeOf(file);
    const kept = await readFileOf(file).catch(() => undefined);
    if (kept === undefined) return undefined;
    if (!pluginOAuthDue(kept, now())) return kept.token;
    let pair: PluginOAuthPair | undefined;
    try {
      const answer = await post(
        spec.token,
        {
          grant_type: "refresh_token",
          refresh_token: kept.refresh_token ?? "",
          client_id: kept.client_id,
        },
        o,
      );
      pair = answer.status < 300 ? pairOf(answer.body, now()) : undefined;
    } catch {
      pair = undefined;
    }
    if (pair === undefined) return kept.token;
    const { expires_at: _e, refresh_token: _r, refresh_expires_at: _x, ...rest } = kept;
    // A service that does not rotate keeps the refresh token it gave, and its end.
    const refreshToken = pair.refresh_token ?? kept.refresh_token;
    const refreshEnds =
      pair.refresh_token !== undefined ? pair.refresh_expires_at : kept.refresh_expires_at;
    const renewed: PluginOAuthRecord = {
      ...rest,
      token: pair.token,
      ...(pair.scope === undefined ? {} : { scope: pair.scope }),
      ...(pair.expires_at === undefined ? {} : { expires_at: pair.expires_at }),
      ...(refreshToken === undefined ? {} : { refresh_token: refreshToken }),
      ...(refreshEnds === undefined ? {} : { refresh_expires_at: refreshEnds }),
    };
    const current = await readFileOf(file).catch(() => undefined);
    const same =
      current !== undefined && current.token === kept.token && current.set_at === kept.set_at;
    if (!same || !(await writeRecord(file, renewed, () => changeOf(file) === before))) {
      return (await readFileOf(file).catch(() => undefined))?.token;
    }
    for (const listener of renewedListeners) {
      await Promise.resolve()
        .then(listener)
        .catch(() => undefined);
    }
    return renewed.token;
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

/** A sign-in of a plugin as the window shows it: whether there is one, and until when it holds. */
export interface PluginSignInView {
  name: string;
  label: string;
  host: string;
  scopes: string[];
  connected: boolean;
  set_by?: string;
  set_at?: number;
  expires_at?: number;
  refresh_expires_at?: number;
  /** The sign-in has run out and cannot be renewed: the person signs in again. */
  expired?: boolean;
}

export async function pluginSignIns(
  base: string,
  plugin: string,
  oauth: Record<string, PluginOAuth> | undefined,
  now: number = Date.now(),
): Promise<PluginSignInView[]> {
  const out: PluginSignInView[] = [];
  for (const [name, spec] of Object.entries(oauth ?? {})) {
    const host = new URL(spec.authorize).host;
    const r = await readPluginOAuth(base, plugin, name, spec).catch(() => undefined);
    const view: PluginSignInView = {
      name,
      label: spec.label ?? host,
      host,
      scopes: [...spec.scopes],
      connected: r !== undefined,
    };
    if (r !== undefined) {
      view.set_by = r.set_by;
      view.set_at = r.set_at;
      if (r.expires_at !== undefined) view.expires_at = r.expires_at;
      if (r.refresh_expires_at !== undefined) view.refresh_expires_at = r.refresh_expires_at;
      const tokenGone = r.expires_at !== undefined && now >= r.expires_at;
      const refreshGone =
        r.refresh_token === undefined ||
        (r.refresh_expires_at !== undefined && now >= r.refresh_expires_at);
      if (tokenGone && refreshGone) view.expired = true;
    }
    out.push(view);
  }
  return out;
}
