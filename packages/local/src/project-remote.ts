/**
 * The remote a run's repository is pushed to and named by on its code host, as the node knows it: the clone URL of the
 * project's catalog (written by the node and the person under the state base), else the `origin` of the project's main
 * checkout. Never the configuration of a run's working copy: its agent may rewrite `origin` or its `pushurl` there, and
 * the node pushes with the person's sign-in.
 */
import { git } from "./git";
import { readProjectIdentity } from "./project-identity";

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
  return (await originOf(projectRoot, o.push === true)) || undefined;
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
