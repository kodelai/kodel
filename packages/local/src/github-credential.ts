/**
 * The node's own sign-in to GitHub (`docs/daemon.md`, "Connect GitHub"): `<base>/secrets/node/github.json`, mode
 * 0600, beside the projects' secrets and outside every repository and the history base. Written when a person
 * connects GitHub from the window, removed when they disconnect it. The token is never shown: `view` gives the
 * account and when, `token` is for the node's own calls (a clone, the list of repositories, a project's secret).
 *
 * GitHub may give a token that expires (8 hours) with a refresh token (6 months without use): `githubToken` then
 * trades the refresh token for a new pair before the token runs out, so the sign-in lasts as long as it is used.
 * When GitHub refuses that trade, or answers 401 to a call made with the token, the refusal is kept in the file
 * (`refused`): kodel stops asking, the window says the sign-in was refused and offers to connect again (F26).
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";

export const GITHUB_CREDENTIAL_VERSION = 1;

export interface GitHubCredential {
  token: string;
  /** The account GitHub said the token is of. */
  login: string;
  /** The scopes GitHub granted, as it said them. */
  scope: string;
  /** Who connected it: `local` or `device <id>`. */
  set_by: string;
  set_at: number;
  /** The OAuth app the token is of: a refresh goes to the same one. */
  client_id?: string;
  /** When the token stops working, if GitHub said it expires; with the refresh token that renews it. */
  expires_at?: number;
  refresh_token?: string;
  refresh_expires_at?: number;
  /**
   * When GitHub refused the sign-in, and how: `renewal`, it would not renew the token; `token`, it answered 401 to a
   * call made with it. Cleared by a new connect, which writes a new sign-in.
   */
  refused_at?: number;
  refused?: GitHubRefusal;
  /** GitHub's own error code of a refused renewal (`bad_refresh_token`), one word. */
  refused_error?: string;
}

export type GitHubRefusal = "renewal" | "token";

/** What may be shown of the sign-in: everything but the token and the refresh token. */
export type GitHubCredentialView = Omit<GitHubCredential, "token" | "refresh_token">;

export const githubCredentialFile = (base: string): string =>
  join(base, "secrets", "node", "github.json");

export async function readGitHubCredential(base: string): Promise<GitHubCredential | undefined> {
  let text: string;
  try {
    text = await readFile(githubCredentialFile(base), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new KodelError("UNSUPPORTED_FORMAT", "the node's GitHub sign-in is not JSON");
  }
  const r = raw as Partial<GitHubCredential & { v: number }> | null;
  if (
    r?.v !== GITHUB_CREDENTIAL_VERSION ||
    typeof r.token !== "string" ||
    r.token === "" ||
    typeof r.login !== "string" ||
    typeof r.set_by !== "string" ||
    typeof r.set_at !== "number"
  ) {
    throw new KodelError("UNSUPPORTED_FORMAT", "the node's GitHub sign-in cannot be read");
  }
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
  const time = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const clientId = str(r.client_id);
  const expiresAt = time(r.expires_at);
  const refreshToken = str(r.refresh_token);
  const refreshExpiresAt = time(r.refresh_expires_at);
  const refusedAt = time(r.refused_at);
  const refused = r.refused === "renewal" || r.refused === "token" ? r.refused : undefined;
  const refusedError = errorWord(r.refused_error);
  return {
    token: r.token,
    login: r.login,
    scope: typeof r.scope === "string" ? r.scope : "",
    set_by: r.set_by,
    set_at: r.set_at,
    ...(clientId === undefined ? {} : { client_id: clientId }),
    ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
    ...(refreshToken === undefined ? {} : { refresh_token: refreshToken }),
    ...(refreshExpiresAt === undefined ? {} : { refresh_expires_at: refreshExpiresAt }),
    ...(refusedAt === undefined || refused === undefined
      ? {}
      : {
          refused_at: refusedAt,
          refused,
          ...(refusedError === undefined ? {} : { refused_error: refusedError }),
        }),
  };
}

/** GitHub's error code as kept and logged: a short lower-case word, else nothing (never GitHub's free text). */
const errorWord = (v: unknown): string | undefined =>
  typeof v === "string" && /^[a-z0-9_]{1,64}$/.test(v) ? v : undefined;

/**
 * How the sign-in stands, from the file alone: `refused` once GitHub refused it, `expired` once its token ran out and
 * nothing renews it, `ok` otherwise (a token due for renewal is renewed by the next call).
 */
export function githubSignInState(c: GitHubCredential, now: number): "ok" | "expired" | "refused" {
  if (c.refused_at !== undefined) {
    // A renewal refused leaves the token working until it runs out.
    if (c.refused === "renewal" && c.expires_at !== undefined && now < c.expires_at) return "ok";
    return c.refused === "renewal" ? "expired" : "refused";
  }
  if (c.expires_at !== undefined && now >= c.expires_at && !githubTokenRenewable(c, now))
    return "expired";
  return "ok";
}

/** Whether there is what renews the token: a refresh token still good, the app it is of, and no refusal. */
export const githubTokenRenewable = (c: GitHubCredential, now: number): boolean =>
  c.refresh_token !== undefined &&
  c.client_id !== undefined &&
  c.refused_at === undefined &&
  (c.refresh_expires_at === undefined || now < c.refresh_expires_at);

/**
 * The changes of the sign-in a person made in this process (a connect, a disconnect), counted per file: a renewal
 * that began before one writes nothing.
 */
const changes = new Map<string, number>();
const changeOf = (file: string): number => changes.get(file) ?? 0;
const changed = (file: string): number => {
  const next = changeOf(file) + 1;
  changes.set(file, next);
  return next;
};

/** Write the file; `still` is asked just before it is put in place, and a no leaves the file as it was. */
async function writeCredentialFile(
  base: string,
  credential: GitHubCredential,
  still: () => boolean | Promise<boolean> = () => true,
): Promise<boolean> {
  const file = githubCredentialFile(base);
  await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tmp, `${JSON.stringify({ v: GITHUB_CREDENTIAL_VERSION, ...credential })}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    await chmod(tmp, 0o600);
    if (!(await still())) return false;
    await rename(tmp, file);
    return true;
  } finally {
    await rm(tmp, { force: true });
  }
}

/** A person's connect: the sign-in from now on, whatever a renewal in flight would have written. */
export async function writeGitHubCredential(
  base: string,
  credential: GitHubCredential,
): Promise<void> {
  changed(githubCredentialFile(base));
  await writeCredentialFile(base, credential);
}

/**
 * A person's disconnect; whether there was a sign-in. A renewal in flight never writes the sign-in back: in this
 * process it sees the change, and one of another process holds the lock this waits for (a disconnect never fails for
 * it: past the wait the file is removed all the same).
 */
export async function removeGitHubCredential(base: string): Promise<boolean> {
  const file = githubCredentialFile(base);
  const mine = changed(file);
  const had = (await readGitHubCredential(base).catch(() => undefined)) !== undefined;
  const running = renewing.get(file);
  if (running !== undefined) {
    await rm(file, { force: true });
    // Once the renewal of this process ends, the file is removed again unless the person connected since.
    void running
      .catch(() => undefined)
      .then(() => (changeOf(file) === mine ? rm(file, { force: true }) : undefined))
      .catch(() => undefined);
    return had;
  }
  const lock = `${file}.lock`;
  // A node that never signed in has no folder for the lock yet.
  await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
  const locked = await takeLock(lock, (ms) => new Promise<void>((r) => setTimeout(r, ms)));
  try {
    await rm(file, { force: true });
  } finally {
    if (locked) await rm(lock, { recursive: true, force: true });
  }
  return had;
}

/** A token is renewed this long before GitHub says it expires: a call made with it has time to end. */
export const GITHUB_REFRESH_MARGIN_MS = 10 * 60_000;
const LOCK_WAIT_MS = 20_000;
/** A lock older than this was left by a process that died while it renewed. */
const LOCK_STALE_MS = 60_000;
const REFRESH_TIMEOUT_MS = 15_000;

export interface GitHubTokenOptions {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** GitHub's web address; a test points it at a fake. */
  web?: string;
}

/** Whether the token is to be renewed now: it expires soon and there is what renews it. */
export function githubTokenDue(c: GitHubCredential, now: number): boolean {
  return (
    c.expires_at !== undefined &&
    now >= c.expires_at - GITHUB_REFRESH_MARGIN_MS &&
    githubTokenRenewable(c, now)
  );
}

type Renewed = () => void | Promise<void>;
const renewedListeners = new Set<Renewed>();

/** Called after this process renewed the token (the node redacts the new one); gives the call that stops it. */
export function onGitHubTokenRenewed(listener: Renewed): () => void {
  renewedListeners.add(listener);
  return () => renewedListeners.delete(listener);
}

/** Why GitHub refused the sign-in, for the node's log: kodel's words and GitHub's error code, never a token. */
export interface GitHubRefused {
  refused: GitHubRefusal;
  /** GitHub's error code of a refused renewal, when it gave one. */
  error?: string;
  login: string;
}
type Refused = (why: GitHubRefused) => void | Promise<void>;
const refusedListeners = new Set<Refused>();

/** Called once when this process finds GitHub refused the sign-in (the node logs it); gives the call that stops it. */
export function onGitHubSignInRefused(listener: Refused): () => void {
  refusedListeners.add(listener);
  return () => refusedListeners.delete(listener);
}

/** The line the node logs for a refusal. */
export function githubRefusedLine(why: GitHubRefused): string {
  const what =
    why.refused === "renewal"
      ? `GitHub refused to renew the node's GitHub sign-in (${why.login})${why.error === undefined ? "" : `: ${why.error}`}`
      : `GitHub no longer accepts the node's GitHub sign-in (${why.login}): it answered 401`;
  return `${what}; connect GitHub again in the node's settings`;
}

/** The refusals told to the listeners in this process: by the sign-in (when it was made) and the refusal. */
const told = new Set<string>();

async function tellRefused(why: GitHubRefused, key: string): Promise<void> {
  if (told.has(key)) return;
  told.add(key);
  for (const listener of refusedListeners) {
    await Promise.resolve()
      .then(() => listener(why))
      .catch(() => undefined);
  }
}

/**
 * Tell the listeners of a refusal kept in `c` that this process has not told of: one found by another process (a
 * command, a plugin's check) is logged by the node when it reads the sign-in.
 */
export async function noteGitHubRefusal(c: GitHubCredential): Promise<void> {
  if (c.refused_at === undefined || c.refused === undefined) return;
  await tellRefused(
    {
      refused: c.refused,
      login: c.login,
      ...(c.refused_error === undefined ? {} : { error: c.refused_error }),
    },
    `${c.set_at}:${c.login}:${c.refused}:${c.refused_at}`,
  );
}

/** The sign-in on disk is still `kept` (no connect or disconnect since, in any process). */
async function stillKept(base: string, kept: GitHubCredential): Promise<boolean> {
  const current = await readGitHubCredential(base).catch(() => undefined);
  return current !== undefined && current.token === kept.token && current.set_at === kept.set_at;
}

/**
 * GitHub answered 401 to a call made with `token`: keep that the sign-in is refused, unless the sign-in changed since
 * (a new connect, a renewal) or the refusal is already kept. Whether it was kept now.
 */
export async function markGitHubTokenRefused(
  base: string,
  token: string,
  o: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<boolean> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const file = githubCredentialFile(base);
  const kept = await readGitHubCredential(base).catch(() => undefined);
  if (kept === undefined || kept.token !== token || kept.refused === "token") return false;
  // A token that ran out and can still be renewed is renewed by the next call, not refused (a node that slept).
  if (githubTokenDue(kept, now())) return false;
  const lock = `${file}.lock`;
  if (!(await takeLock(lock, sleep))) return false;
  let marked: GitHubCredential | undefined;
  try {
    const before = changeOf(file);
    const current = await readGitHubCredential(base).catch(() => undefined);
    if (
      current === undefined ||
      current.token !== token ||
      current.refused === "token" ||
      githubTokenDue(current, now())
    ) {
      return false;
    }
    const { refused_error: _e, ...rest } = current;
    marked = { ...rest, refused_at: now(), refused: "token" };
    const was = current;
    const still = async () => changeOf(file) === before && (await stillKept(base, was));
    if (!(await writeCredentialFile(base, marked, still))) return false;
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
  await noteGitHubRefusal(marked);
  return true;
}

// One renewal at a time in a process: a refresh token works once, so a second one at the same time would fail.
const renewing = new Map<string, Promise<string | undefined>>();

/**
 * The node's GitHub token for a call, renewed first when it is about to expire. Undefined when the node is not signed
 * in. When GitHub refuses the renewal (the refresh token expired or was revoked) or cannot be reached, the token kept
 * is given as it is: the call then says that GitHub refused it, and the person connects GitHub again.
 */
export async function githubToken(
  base: string,
  o: GitHubTokenOptions = {},
): Promise<string | undefined> {
  const now = o.now ?? Date.now;
  const kept = await readGitHubCredential(base).catch(() => undefined);
  if (kept === undefined) return undefined;
  if (!githubTokenDue(kept, now())) return kept.token;
  const file = githubCredentialFile(base);
  let running = renewing.get(file);
  if (running === undefined) {
    running = renewLocked(base, o).finally(() => renewing.delete(file));
    renewing.set(file, running);
  }
  return running;
}

/** Take the lock beside the file (a folder); false when it is still held after `LOCK_WAIT_MS`. */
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

async function renewLocked(base: string, o: GitHubTokenOptions): Promise<string | undefined> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // Other processes of the node (a command, a plugin's check) renew under the same lock, beside the file.
  const file = githubCredentialFile(base);
  const lock = `${file}.lock`;
  if (!(await takeLock(lock, sleep))) {
    return (await readGitHubCredential(base).catch(() => undefined))?.token;
  }
  try {
    const before = changeOf(file);
    // Another process may have renewed it while this one waited.
    const kept = await readGitHubCredential(base).catch(() => undefined);
    if (kept === undefined) return undefined;
    if (!githubTokenDue(kept, now())) return kept.token;
    const answer = await askRenewal(kept, o, now);
    if (answer === undefined) return kept.token;
    if ("refused" in answer) {
      // GitHub said no: keep it, so nothing asks again and the window says so; the token works until it runs out.
      const marked: GitHubCredential = {
        ...kept,
        refused_at: now(),
        refused: "renewal",
        ...(answer.error === undefined ? {} : { refused_error: answer.error }),
      };
      const still = async () => changeOf(file) === before && (await stillKept(base, kept));
      if (await writeCredentialFile(base, marked, still)) await noteGitHubRefusal(marked);
      return (await readGitHubCredential(base).catch(() => undefined))?.token;
    }
    const renewed = answer.renewed;
    // The person may have disconnected or connected again while GitHub answered: then that stands.
    const current = await readGitHubCredential(base).catch(() => undefined);
    const same =
      current !== undefined && current.token === kept.token && current.set_at === kept.set_at;
    if (!same || !(await writeCredentialFile(base, renewed, () => changeOf(file) === before))) {
      return (await readGitHubCredential(base).catch(() => undefined))?.token;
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

const WORD = /^[\x21-\x7e]{1,1024}$/;
const seconds = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v * 1000 : undefined;

/**
 * GitHub's new pair for the refresh token; `refused` when GitHub answered with an error (it will not renew this one:
 * a refresh token used or revoked, an app that wants its client secret); undefined when it could not be asked or gave
 * an answer that is neither.
 */
async function askRenewal(
  kept: GitHubCredential,
  o: GitHubTokenOptions,
  now: () => number,
): Promise<{ renewed: GitHubCredential } | { refused: true; error?: string } | undefined> {
  const get = o.fetch ?? fetch;
  let answer: unknown;
  try {
    const response = await get(`${o.web ?? "https://github.com"}/login/oauth/access_token`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "kodel",
      },
      // A token of the device flow is renewed with no client secret.
      body: new URLSearchParams({
        client_id: kept.client_id ?? "",
        grant_type: "refresh_token",
        refresh_token: kept.refresh_token ?? "",
      }).toString(),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    // A server error or a rate limit is not GitHub's answer about this refresh token: asked again later.
    if (response.status >= 500 || response.status === 429) return undefined;
    answer = await response.json();
  } catch {
    return undefined;
  }
  const a = (answer ?? {}) as Record<string, unknown>;
  if (typeof a.access_token !== "string" || !WORD.test(a.access_token)) {
    if (typeof a.error !== "string") return undefined;
    const error = errorWord(a.error);
    return { refused: true, ...(error === undefined ? {} : { error }) };
  }
  const at = now();
  const expiresIn = seconds(a.expires_in);
  const refreshIn = seconds(a.refresh_token_expires_in);
  const refresh =
    typeof a.refresh_token === "string" && WORD.test(a.refresh_token) ? a.refresh_token : undefined;
  const {
    expires_at: _e,
    refresh_token: _r,
    refresh_expires_at: _x,
    refused_at: _ra,
    refused: _rf,
    refused_error: _re,
    ...rest
  } = kept;
  const renewed: GitHubCredential = {
    ...rest,
    token: a.access_token,
    ...(typeof a.scope === "string" ? { scope: a.scope } : {}),
    ...(expiresIn === undefined ? {} : { expires_at: at + expiresIn }),
    ...(refresh === undefined ? {} : { refresh_token: refresh }),
    ...(refresh === undefined || refreshIn === undefined
      ? {}
      : { refresh_expires_at: at + refreshIn }),
  };
  return { renewed };
}
