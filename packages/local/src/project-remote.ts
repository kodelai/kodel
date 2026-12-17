/**
 * The remote a run's repository is pushed to and named by on its code host, and the repository a plugin is told of
 * (`host.project.repos`, the tracker of its issues), as the node knows it: the clone URL of the project's catalog
 * (written by the node and the person under the state base), else the `origin` of the project's main checkout as kodel
 * first read it, pinned under the state base (`origin-pin.json`). Never git's configuration as it is now: a run's
 * worktree shares `.git/config` with the main checkout, so an agent that rewrites `origin` or its `pushurl` there
 * rewrites the project's own, and the node reads and writes the code host with the person's sign-in.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProjectRepo } from "@kodel-ai/pipeline-core/plugins";
import { git } from "./git";
import { readProjectIdentity } from "./project-identity";
import { projectHome } from "./project-settings";

/** The file of the pinned origin in the project's folder under the state base. */
export const ORIGIN_PIN_FILE = "origin-pin.json";
const ORIGIN_PIN_VERSION = 1;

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
  if (typeof url === "string" && url !== "") return url;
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
 * The `origin` of the project's main checkout as kodel first read it (its push url too, when it has one), for a project
 * whose catalog names no clone URL. The first read pins it (`origin-pin.json` in the project's folder under the state
 * base) and every later read answers the pin, whatever git's configuration says by then: the person changes it by
 * giving the project's repository a clone URL in its settings. A checkout with no `origin` pins nothing yet. A pin that
 * cannot be read answers nothing: never the configuration an agent may have rewritten.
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
  const kept = await readPin(file);
  if (kept !== "none") return kept;
  const url = await originOf(projectRoot, false);
  if (url === "") return undefined;
  const push = await originOf(projectRoot, true);
  const pin = { url, ...(push === "" || push === url ? {} : { pushUrl: push }) };
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    // `wx`: the first pin stays; a process that pinned at the same moment wins, and its pin is what is answered.
    await writeFile(
      file,
      `${JSON.stringify({
        v: ORIGIN_PIN_VERSION,
        url: pin.url,
        ...(pin.pushUrl === undefined ? {} : { push_url: pin.pushUrl }),
        pinned_at: new Date().toISOString(),
      })}\n`,
      { flag: "wx", mode: 0o600 },
    );
    return pin;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return pin;
    const other = await readPin(file);
    return other === "none" ? undefined : other;
  }
}

/** A pin as it is kept: `none` when there is no file; undefined when it cannot be read (fail closed). */
async function readPin(
  file: string,
): Promise<{ url: string; pushUrl?: string } | undefined | "none"> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : undefined;
  }
  try {
    const raw = JSON.parse(text) as { v?: unknown; url?: unknown; push_url?: unknown };
    if (raw.v !== ORIGIN_PIN_VERSION || typeof raw.url !== "string" || raw.url === "") {
      return undefined;
    }
    return {
      url: raw.url,
      ...(typeof raw.push_url === "string" && raw.push_url !== "" ? { pushUrl: raw.push_url } : {}),
    };
  } catch {
    return undefined;
  }
}

/** The url of `origin` of the project's main checkout (its push url for a push), as git gives it. */
async function originOf(root: string, push: boolean): Promise<string> {
  const read = async (args: string[]) =>
    (await git(args, root).catch(() => ({ stdout: "" }))).stdout.trim();
  return (
    (push ? await read(["remote", "get-url", "--push", "origin"]) : "") ||
    (await read(["remote", "get-url", "origin"]))
  );
}
