/**
 * The remote a run's repository is fetched from, pushed to and named by on its code host, and the repository a plugin
 * is told of (`host.project.repos`, the tracker of its issues), as the node knows it: the clone URL of the project's
 * catalog (written by the node and the person under the state base), else the `origin` of the project's main checkout
 * as the node recorded it with the project's identity (`origin-pin.json`, `@kodel-ai/pipeline-core`'s `OriginPin`).
 * Never git's configuration as it is now: a run's worktree shares `.git/config` with the main checkout, so an agent
 * that rewrites `origin`, its `pushurl` or a `url.*.insteadOf` there rewrites the project's own, and the node reads and
 * writes the code host with the person's sign-in.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeOriginPin,
  encodeOriginPin,
  ORIGIN_PIN_VERSION,
  withoutCredentials,
} from "@kodel-ai/pipeline-core";
import type { ProjectRepo } from "@kodel-ai/pipeline-core/plugins";
import { git } from "./git";
import { readProjectIdentity } from "./project-identity";
import { projectHome } from "./project-settings";

/** The file of the pinned origin in the project's folder under the state base. */
export const ORIGIN_PIN_FILE = "origin-pin.json";

/** A url without the credential it may carry (`https://user:p/ss@host/…` -> `https://host/…`). */
export function withoutCredential(url: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
  try {
    const u = new URL(url);
    if (u.username === "" && u.password === "") return url;
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    // Not a url `URL` reads: everything up to its last `@` is taken for the credential.
    return url.replace(/^([a-z][a-z0-9+.-]*:\/\/).*@/i, "$1");
  }
}

/**
 * The remote of a repository of the project: `name` is its name in the catalog (a clone of a workspace of several);
 * the primary one when absent or when the catalog has no such name. Undefined when the node knows none. As it is
 * written (a credential the person put in it included): strip it (`withoutCredential`) before a plugin sees it.
 * Throws for a pin that cannot be read (`CONFIG_INVALID`) or is of a newer format (`UNSUPPORTED_FORMAT`).
 */
export async function projectRemote(
  projectRoot: string,
  env: Record<string, string | undefined> = process.env,
  name?: string,
  /** The address a push goes to (the main checkout's `pushurl` of origin, when it has one), not the one it is named by. */
  o: { push?: boolean } = {},
): Promise<string | undefined> {
  const identity = await readProjectIdentity(projectRoot, env).catch(() => undefined);
  const repos = identity?.repositories ?? [];
  const repo =
    (name === undefined ? undefined : repos.find((r) => r.name === name)) ??
    repos.find((r) => r.primary);
  const url = (repo as { clone_url?: string } | undefined)?.clone_url;
  if (typeof url === "string" && url !== "") {
    // The clone URL the identity recorded from the pinned origin: the pin as written answers for it (the credential
    // the person put in it, and its push url), unless the person gave the repository another clone URL since.
    if (repo?.primary) {
      const pinned = await pinnedOrigin(projectRoot, env).catch(() => undefined);
      if (pinned !== undefined && withoutCredentials(pinned.url) === url) {
        return (o.push === true ? pinned.pushUrl : undefined) ?? pinned.url;
      }
    }
    return url;
  }
  if (name !== undefined && repos.some((r) => r.name === name)) return undefined;
  const pinned = await pinnedOrigin(projectRoot, env);
  return (o.push === true ? pinned?.pushUrl : undefined) ?? pinned?.url;
}

/**
 * The project's own repository as a plugin is told of it (`host.project.repos`, `repos` of api 1): the remote the node
 * knows (`projectRemote`), without a credential. Never the checkout's other remotes or its `origin` as it is now.
 */
export async function projectBoundRepos(
  projectRoot: string,
  env: Record<string, string | undefined> = process.env,
): Promise<ProjectRepo[]> {
  const url = await projectRemote(projectRoot, env).catch(() => undefined);
  return url === undefined ? [] : [{ remote: "origin", url: withoutCredential(url) }];
}

/**
 * The `origin` the node recorded with the project's identity (its push url too, when it has one). Only read here:
 * nothing a run, a plugin or a look of the node does writes it (`pinOrigin` is called where the identity is made).
 * Undefined when there is no pin; a pin that cannot be read or is newer throws, so it is never taken for "none".
 */
export async function pinnedOrigin(
  projectRoot: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ url: string; pushUrl?: string } | undefined> {
  let file: string;
  try {
    file = join((await projectHome(projectRoot, env)).folder, ORIGIN_PIN_FILE);
  } catch {
    return undefined;
  }
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const pin = decodeOriginPin(text, `the pinned origin (${file})`);
  return { url: pin.url, ...(pin.push_url === undefined ? {} : { pushUrl: pin.push_url }) };
}

/**
 * Records the `origin` of the checkout at `root` in `folder` (the project's folder under the state base), as its
 * configuration writes it: `remote.origin.url` and `remote.origin.pushurl`, no `insteadOf` applied (a rewrite present
 * now would otherwise be pinned for good). Called once, where the project's identity is made: by `project add`, or by
 * the first kodel process of a project no node serves, before any run of it has a worktree. A pin that is there stays
 * (`wx`); a checkout with no `origin` pins nothing. Never throws: a pin it could not write is no pin, and a project
 * with none fetches and pushes nowhere until the person gives its repository a clone URL.
 */
export async function pinOrigin(root: string, folder: string): Promise<void> {
  const url = await rawConfig(root, "remote.origin.url");
  if (url === "") return;
  const push = await rawConfig(root, "remote.origin.pushurl");
  try {
    const text = encodeOriginPin({
      v: ORIGIN_PIN_VERSION,
      url,
      ...(push === "" || push === url ? {} : { push_url: push }),
      pinned_at: new Date().toISOString(),
    });
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, ORIGIN_PIN_FILE), text, { flag: "wx", mode: 0o600 });
  } catch {
    // EEXIST: the first pin stays. Anything else: no pin, which answers no remote (fail closed).
  }
}

/** One value of git's configuration of `root` as written, or "" when it has none. */
async function rawConfig(root: string, key: string): Promise<string> {
  return (await git(["config", "--get", key], root).catch(() => ({ stdout: "" }))).stdout.trim();
}

/**
 * Why git, run in `root`, would not fetch from (or push to) `url` itself: a `url.<base>.insteadOf` (or
 * `pushInsteadOf`) of the repository's own configuration (local, worktree, or a file it includes) that rewrites it.
 * Those are written where a run's agent may write; the person's global and system rules are theirs and stay. Undefined
 * when nothing of the repository rewrites it; a configuration git cannot list is a reason too.
 */
export async function repositoryRewrite(
  root: string,
  url: string,
  push: boolean,
): Promise<string | undefined> {
  let listed: string;
  try {
    listed = (await git(["config", "--show-scope", "-z", "--list"], root)).stdout;
  } catch {
    return "the repository's git configuration could not be read";
  }
  const fields = listed.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const scope = fields[i] ?? "";
    if (scope === "global" || scope === "system" || scope === "command") continue;
    const entry = fields[i + 1] ?? "";
    const cut = entry.indexOf("\n");
    if (cut < 0) continue;
    const key = entry.slice(0, cut).toLowerCase();
    const value = entry.slice(cut + 1);
    const rule = /^url\..*\.(insteadof|pushinsteadof)$/.exec(key);
    if (rule === null || value === "" || !url.startsWith(value)) continue;
    if (rule[1] === "pushinsteadof" && !push) continue;
    return `the repository's own git configuration (${scope}) rewrites the project's remote (${key})`;
  }
  return undefined;
}

/** `repositoryRewrite` as a refusal: throws when the repository's own configuration would send git elsewhere. */
export async function assertNotRewritten(root: string, url: string, push: boolean): Promise<void> {
  const why = await repositoryRewrite(root, url, push);
  if (why !== undefined) throw new Error(`${why}: the node does not follow it`);
}
